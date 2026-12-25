/**
 * Differential test: official DSH pwsh executor (dsh-pwsh-sandbox over
 * dsh-pwsh-local/subprocess-local) versus the pooled shell pool, on the same
 * commands, same workspace and same real ACL confinement.
 *
 * Run from the DSH checkout root:
 *   & 'C:\Program Files\nodejs\node.exe' --import tsx/esm `
 *     '..\packages\dsh-shell-pool\diff-test.ts'
 *
 * Each case records PASS/FAIL (or BLOCKED when the environment cannot spawn
 * either side at all) with the actual stdout/stderr/exitCode/denial/timeout
 * and orphan facts of both executors. Results are printed and written to
 * diff-test.results.json next to this file.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { PersistedSessionDataService } from '@deepseek-ai/dsh-session-data-persisted'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { SandboxPwshExecutor } from '@deepseek-ai/dsh-pwsh-sandbox'
import { ShellPool } from './core.ts'
import type { CommandRecord, PoolKey, ShellPoolOptions } from './core.ts'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const DSH_ROOT = fileURLToPath(new URL('../../deepseek-harness', import.meta.url))
const PWSH = existsSync('C:\\Program Files\\PowerShell\\7\\pwsh.exe') ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' : 'pwsh'
const RUN_ROOT = mkdtempSync(join(HERE, '.tmp-diff-'))
const RUN_ID = RUN_ROOT.split(/[\\/]/).pop() as string
const WS = join(RUN_ROOT, 'ws')
const POOL_TEMP = join(RUN_ROOT, 'pool-temp')
const CLEANUP_TARGETS: string[] = []

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
const msg = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const psq = (value: string): string => `'${value.replaceAll("'", "''")}'`
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

const lines: string[] = []
function record(line: string): void {
  lines.push(line)
  console.log(line)
}

interface Outcome {
  stdout: string
  stderr: string
  exitCode: number | null
  timedOut: boolean
  aborted: boolean
  denied: boolean
  elapsedMs: number
  error: string | null
  /** Pool-only facts. */
  pid?: number | null
  hasChildren?: boolean
  completed?: boolean
}

const emptyOutcome = (error: string): Outcome => ({
  stdout: '', stderr: '', exitCode: null, timedOut: false, aborted: false, denied: false, elapsedMs: 0, error,
})

const norm = (text: string): string => text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/[ \t]+$/gm, '').trimEnd()

/** Process snapshot used for orphan detection (pwsh/cmd/ping). */
function processSnapshot(): Set<string> | null {
  const names = new Set(['pwsh', 'cmd', 'ping'])
  // tasklist avoids spawning a tracked pwsh/powershell process of our own and
  // works in constrained/Medium-IL shells where pipe-spawning powershell.exe
  // failed in the earlier run.
  try {
    const out = execFileSync('tasklist.exe', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 15_000 })
    const snapshot = new Set<string>()
    for (const line of out.split(/\r?\n/)) {
      const match = /^"([^"]+)","(\d+)"/.exec(line.trim())
      if (match === null) continue
      const name = (match[1] as string).toLowerCase().replace(/\.exe$/, '')
      if (names.has(name)) snapshot.add(`${name}:${match[2] as string}`)
    }
    return snapshot
  } catch { /* fall through to the pwsh snapshot */ }
  try {
    const out = execFileSync(PWSH, ['-NoProfile', '-NonInteractive', '-Command',
      "Get-Process -Name pwsh,cmd,ping -ErrorAction SilentlyContinue | Where-Object { $_.Id -ne $PID } | ForEach-Object { $_.ProcessName + ':' + $_.Id }"],
    { encoding: 'utf8', windowsHide: true, timeout: 15_000 })
    return new Set(out.split(/\r?\n/).map((line) => line.trim().toLowerCase()).filter((line) => line.length > 0))
  } catch {
    return null
  }
}

function poolPids(pool: ShellPool): Set<string> {
  const pids = new Set<string>()
  for (const session of pool.stats().sessions) {
    for (const pid of [...session.readyPids, ...session.sparePids, ...session.leasedPids, ...session.boundPids]) pids.add(`pwsh:${pid}`)
  }
  return pids
}

/**
 * Wait until the pool's asynchronous spare/bound creation has finished, so
 * every pool-managed REPL pid is visible in pool.stats(). Before this point a
 * freshly spawned refill spare already exists in the process table but has not
 * yet completed its startup handshake and is therefore not in `spares` yet;
 * snapshotting then would misclassify that managed spare as an orphan.
 */
async function waitPoolQuiescent(timeoutMs = 15_000): Promise<boolean> {
  if (pool === undefined) return false
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const stats = pool.stats()
      const busy = stats.sessions.some((session) => session.creating > 0 || session.leased > 0)
      if (!busy) {
        await sleep(100)
        return true
      }
    } catch { return false }
    if (Date.now() > deadline) return false
    await sleep(50)
  }
}

interface CaseSpec {
  id: string
  title: string
  command: string
  timeoutMs?: number
  workdir?: string
  /** stderr equality: exact normalized, semantic (both non-empty + keywords), or ignored (timeout/child cases). */
  stderrMode: 'exact' | 'semantic' | 'ignore'
  stderrIncludes?: string[]
  expectTimedOut?: boolean
  /** Do not require stdout/exit equality (official may reject oversized argv). */
  diagnostic?: boolean
  /** Extra settling time before the orphan snapshot (short-lived child processes started by the case). */
  orphanSettleMs?: number
  /** A documented intentional stronger behavior of the pool rather than a plain equivalence. */
  intentional?: 'grandchild-output' | 'exit-code' | 'large-command'
}

const results: Array<{ id: string; status: 'PASS' | 'FAIL' | 'BLOCKED'; detail: string; official?: Outcome; pool?: Outcome }> = []
const recordResult = (entry: { id: string; status: 'PASS' | 'FAIL' | 'BLOCKED'; detail: string; official?: Outcome; pool?: Outcome }): void => {
  results.push(entry)
  record(`${entry.status} | ${entry.id} | ${entry.detail}`)
}
const evidence = (outcome: Outcome): string => JSON.stringify({
  stdout: outcome.stdout.slice(0, 240), stderr: outcome.stderr.slice(0, 240), exitCode: outcome.exitCode,
  timedOut: outcome.timedOut, denied: outcome.denied, elapsedMs: Math.round(outcome.elapsedMs),
  error: outcome.error, ...(outcome.error === null && outcome.pid !== undefined ? { pid: outcome.pid, hasChildren: outcome.hasChildren } : {}),
})

let ctx: Context | undefined
let official: any
let pool: ShellPool | undefined
let baseline: Set<string> | null = null

async function runOfficial(command: string, timeoutMs: number, workdir = WS): Promise<Outcome> {
  const started = performance.now()
  try {
    const policy = { mode: 'workspace-write' as const, workspaceRoot: WS }
    const execution = await official.execute(official.resolve({ command, workdir, timeoutMs, sandboxPolicy: policy }))
    const result = await execution.result()
    return {
      stdout: result.stdout?.text ?? '', stderr: result.stderr?.text ?? '', exitCode: result.exitCode ?? null,
      timedOut: result.timedOut === true, aborted: result.aborted === true, denied: result.sandbox?.denied === true,
      elapsedMs: performance.now() - started, error: null,
    }
  } catch (error) {
    return emptyOutcome(`${msg(error)} [${(error as { code?: string })?.code ?? ''}]`)
  }
}

async function runPool(command: string, timeoutMs: number, workdir?: string, key?: PoolKey): Promise<Outcome> {
  const started = performance.now()
  try {
    const sessionKey = key ?? { sessionId: 'diff-official-like', workspaceRoot: WS, mode: 'workspace-write' as const }
    let effective = command
    if (workdir !== undefined && workdir.toLowerCase() !== sessionKey.workspaceRoot.toLowerCase()) {
      effective = `Set-Location -LiteralPath ${psq(workdir)}; ${command}`
    }
    const record2: CommandRecord = await (pool as ShellPool).execute({ ...sessionKey, command: effective, routing: 'stateless', timeoutMs })
    return {
      stdout: record2.stdout, stderr: record2.stderr, exitCode: record2.exitCode, timedOut: record2.timedOut, aborted: record2.aborted,
      denied: record2.sandbox.denied, elapsedMs: performance.now() - started, error: null, pid: record2.pid,
      hasChildren: record2.hasChildren === true, completed: record2.completed,
    }
  } catch (error) {
    return emptyOutcome(msg(error))
  }
}

async function orphanFacts(settleMs = 500): Promise<{ ok: boolean; extra: string[] }> {
  await sleep(settleMs)
  if (baseline === null || pool === undefined) return { ok: false, extra: ['snapshot unavailable'] }
  // Include in-flight spare/bound creation in the managed set before
  // snapshotting; otherwise a just-spawned refill spare (already a process,
  // not yet in stats.spares) is reported as an orphan.
  const quiescent = await waitPoolQuiescent()
  if (!quiescent) return { ok: false, extra: ['pool did not become quiescent within 15s'] }
  const current = processSnapshot()
  if (current === null) return { ok: false, extra: ['snapshot command failed'] }
  const excluded = new Set<string>([...baseline, ...poolPids(pool)])
  return { ok: true, extra: [...current].filter((entry) => !excluded.has(entry)) }
}

function judge(spec: CaseSpec, off: Outcome, pl: Outcome, orphans: { ok: boolean; extra: string[] }): { pass: boolean; diffs: string[]; note: string } {
  const diffs: string[] = []
  let note = ''
  if (spec.intentional === 'exit-code') {
    // Documented stronger behavior: the pool aggregates the real native exit
    // code (7); the official pwsh -Command process exits 1 while still
    // exposing the native code only through its own aggregation.
    if (off.error !== null) diffs.push(`official error: ${off.error}`)
    if (pl.error !== null) diffs.push(`pool error: ${pl.error}`)
    if (off.error === null && pl.error === null) {
      if (norm(off.stdout) !== norm(pl.stdout)) diffs.push(`stdout differs: official=${JSON.stringify(norm(off.stdout))} pool=${JSON.stringify(norm(pl.stdout))}`)
      if (norm(off.stderr) !== norm(pl.stderr)) diffs.push(`stderr differs: official=${JSON.stringify(norm(off.stderr))} pool=${JSON.stringify(norm(pl.stderr))}`)
      if (off.exitCode !== 1 || pl.exitCode !== 7) diffs.push(`expected official exit 1 / pool exit 7, got official=${String(off.exitCode)} pool=${String(pl.exitCode)}`)
      if (off.timedOut || pl.timedOut) diffs.push('unexpected timeout')
      if (off.denied !== pl.denied) diffs.push(`sandbox.denied differs: official=${off.denied} pool=${pl.denied}`)
      if (pl.completed !== true) diffs.push('pool command not completed')
      if (diffs.length === 0) note = 'INTENTIONAL-STRONGER: pool preserves real native exit 7; official pwsh -Command reports 1'
    }
  } else if (spec.intentional === 'large-command') {
    // Documented stronger behavior: the pool carries the command over stdin
    // frames; the official executor passes it in Windows argv (32767 limit).
    const poolOk = pl.error === null && pl.completed === true && pl.exitCode === 0 && norm(pl.stdout) === 'big120-ok' && !pl.timedOut
    const officialHandled = off.error === null && off.exitCode === 0 && norm(off.stdout) === 'big120-ok'
    if (!poolOk) diffs.push(`pool did not complete the 120KB command: ${evidence(pl)}`)
    if (officialHandled) diffs.push('official unexpectedly completed the 120KB command (expected Windows argv limit failure)')
    if (diffs.length === 0) note = `INTENTIONAL-STRONGER: pool executes 120KB via stdin framing; official fails (${off.error ?? `exit ${String(off.exitCode)}`})`
  } else if (spec.intentional === 'grandchild-output') {
    // Pool output may be identical to official (if the grandchild did not
    // inherit the output pipe in this launch mode) or stronger (when it did
    // inherit, the relay collects its post-parent output until EOF).
    if (off.error !== null) diffs.push(`official error: ${off.error}`)
    if (pl.error !== null) diffs.push(`pool error: ${pl.error}`)
    if (off.error === null && pl.error === null) {
      const officialOut = norm(off.stdout)
      const poolOut = norm(pl.stdout)
      const exact = poolOut === officialOut
      const stronger = poolOut.includes('parent-done') && poolOut.includes('child-late')
      if (officialOut !== 'parent-done') diffs.push(`official stdout unexpected: ${JSON.stringify(officialOut)}`)
      if (!exact && !stronger) diffs.push(`pool stdout unexpected: ${JSON.stringify(poolOut)}`)
      if (off.exitCode !== 0 || pl.exitCode !== 0) diffs.push(`exit differs: official=${String(off.exitCode)} pool=${String(pl.exitCode)}`)
      if (norm(off.stderr) !== norm(pl.stderr)) diffs.push(`stderr differs: official=${JSON.stringify(norm(off.stderr))} pool=${JSON.stringify(norm(pl.stderr))}`)
      if (off.denied !== pl.denied) diffs.push(`sandbox.denied differs: official=${off.denied} pool=${pl.denied}`)
      if (off.timedOut || pl.timedOut) diffs.push(`unexpected timeout: official=${off.timedOut} pool=${pl.timedOut}`)
      if (pl.completed !== true) diffs.push('pool command not completed')
      if (diffs.length === 0) {
        note = stronger
          ? 'INTENTIONAL-STRONGER: pool collected descendant output written after the parent returned; official returned parent-done only'
          : 'equivalent output in this environment (the grandchild did not hold the output stream / produced no collected output)'
      }
    }
  } else {
    if (off.error !== null) diffs.push(`official error: ${off.error}`)
    if (pl.error !== null) diffs.push(`pool error: ${pl.error}`)
    if (off.error === null && pl.error === null) {
      if (norm(off.stdout) !== norm(pl.stdout)) diffs.push(`stdout differs: official=${JSON.stringify(norm(off.stdout).slice(0, 300))} pool=${JSON.stringify(norm(pl.stdout).slice(0, 300))}`)
      if (off.exitCode !== pl.exitCode) diffs.push(`exitCode differs: official=${String(off.exitCode)} pool=${String(pl.exitCode)}`)
      if (spec.expectTimedOut === true) {
        if (!off.timedOut) diffs.push('official did not time out')
        if (!pl.timedOut) diffs.push('pool did not time out')
        if (off.aborted) diffs.push('official reported aborted on timeout')
        if (pl.aborted) diffs.push('pool reported aborted on timeout')
        if (off.exitCode !== 1 || pl.exitCode !== 1) diffs.push(`timeout exitCode must be 1 on both: official=${String(off.exitCode)} pool=${String(pl.exitCode)}`)
        if (off.elapsedMs > 8_000) diffs.push(`official timeout took ${off.elapsedMs.toFixed(0)}ms`)
        if (pl.elapsedMs > 8_000) diffs.push(`pool timeout took ${pl.elapsedMs.toFixed(0)}ms`)
      } else if (off.timedOut !== pl.timedOut) {
        diffs.push(`timedOut differs: official=${off.timedOut} pool=${pl.timedOut}`)
      }
      if (off.denied !== pl.denied) diffs.push(`sandbox.denied differs: official=${off.denied} pool=${pl.denied}`)
      if (spec.stderrMode === 'exact') {
        if (norm(off.stderr) !== norm(pl.stderr)) diffs.push(`stderr differs: official=${JSON.stringify(norm(off.stderr).slice(0, 300))} pool=${JSON.stringify(norm(pl.stderr).slice(0, 300))}`)
      } else if (spec.stderrMode === 'semantic') {
        if (off.stderr.trim().length === 0) diffs.push('official stderr empty')
        if (pl.stderr.trim().length === 0) diffs.push('pool stderr empty')
        for (const keyword of spec.stderrIncludes ?? []) {
          if (!off.stderr.toLowerCase().includes(keyword.toLowerCase())) diffs.push(`official stderr missing ${JSON.stringify(keyword)}`)
          if (!pl.stderr.toLowerCase().includes(keyword.toLowerCase())) diffs.push(`pool stderr missing ${JSON.stringify(keyword)}`)
        }
      }
      if (spec.expectTimedOut !== true) {
        if (pl.completed !== true && spec.id !== 'deny-outside-write' && spec.id !== 'error-write-error') diffs.push('pool command not completed')
      }
    }
  }
  if (!orphans.ok) diffs.push(`orphan check unavailable: ${orphans.extra.join(', ')}`)
  else if (orphans.extra.length > 0) diffs.push(`residual processes: ${orphans.extra.join(', ')}`)
  return { pass: diffs.length === 0, diffs, note }
}

async function runCase(spec: CaseSpec): Promise<void> {
  const timeoutMs = spec.timeoutMs ?? 20_000
  const off = await runOfficial(spec.command, timeoutMs, spec.workdir)
  const pl = await runPool(spec.command, timeoutMs, spec.workdir)
  const orphans = await orphanFacts(spec.orphanSettleMs)
  const verdict = judge(spec, off, pl, orphans)
  const headline = verdict.pass ? (verdict.note.length > 0 ? verdict.note : 'equivalent') : verdict.diffs.join(' ; ')
  const detail = `${headline} || official=${evidence(off)} || pool=${evidence(pl)}`
  recordResult({ id: spec.id, status: verdict.pass ? 'PASS' : 'FAIL', detail, official: off, pool: pl })
}

async function concurrentCase(): Promise<void> {
  const jobs: Array<{ session: string; tag: string; command: string }> = []
  for (let s = 0; s < 3; s += 1) {
    for (let c = 0; c < 2; c += 1) {
      const tag = `S${s}C${c}`
      jobs.push({
        session: `diff-conc-${s}`, tag,
        command: `Start-Sleep -Milliseconds ${100 + s * 40 + c * 30}; '${tag}-OUT'; [Console]::Error.WriteLine('${tag}-ERR')`,
      })
    }
  }
  const [off, pl] = await Promise.all([
    Promise.all(jobs.map((job) => runOfficial(job.command, 25_000))),
    Promise.all(jobs.map((job) => runPool(job.command, 25_000, undefined, { sessionId: job.session, workspaceRoot: WS, mode: 'workspace-write' }))),
  ])
  const orphans = await orphanFacts()
  const diffs: string[] = []
  const details: string[] = []
  for (let i = 0; i < jobs.length; i += 1) {
    const o = off[i] as Outcome
    const p = pl[i] as Outcome
    const job = jobs[i] as { tag: string; command: string }
    const d: string[] = []
    if (o.error !== null) d.push(`official error ${o.error}`)
    if (p.error !== null) d.push(`pool error ${p.error}`)
    if (o.error === null && p.error === null) {
      if (norm(o.stdout) !== norm(p.stdout) || !norm(o.stdout).includes(`${job.tag}-OUT`)) d.push(`stdout mismatch ${JSON.stringify(norm(o.stdout))} vs ${JSON.stringify(norm(p.stdout))}`)
      if (norm(o.stderr) !== norm(p.stderr) || !norm(o.stderr).includes(`${job.tag}-ERR`)) d.push(`stderr mismatch ${JSON.stringify(norm(o.stderr))} vs ${JSON.stringify(norm(p.stderr))}`)
      if (o.exitCode !== p.exitCode || o.exitCode !== 0) d.push(`exit mismatch ${String(o.exitCode)} vs ${String(p.exitCode)}`)
    }
    if (d.length > 0) diffs.push(`[${job.tag}] ${d.join(', ')}`)
    details.push(`${job.tag}: official exit=${String(o.exitCode)} out=${JSON.stringify(norm(o.stdout))} err=${JSON.stringify(norm(o.stderr))} | pool exit=${String(p.exitCode)} pid=${String(p.pid)} out=${JSON.stringify(norm(p.stdout))} err=${JSON.stringify(norm(p.stderr))}`)
  }
  if (!orphans.ok) diffs.push(`orphan check unavailable: ${orphans.extra.join(', ')}`)
  else if (orphans.extra.length > 0) diffs.push(`residual processes: ${orphans.extra.join(', ')}`)
  recordResult({
    id: 'concurrent-multi-session', status: diffs.length === 0 ? 'PASS' : 'FAIL',
    detail: `${diffs.length === 0 ? '6 concurrent commands across 3 sessions equivalent' : diffs.join(' ; ')} || ${details.join(' || ')}`,
  })
}

async function main(): Promise<number> {
  record(`RUN ${RUN_ID} | cwd=${process.cwd()} | node=${process.version} | ws=${WS} | pwsh=${PWSH}`)
  mkdirSync(WS, { recursive: true })
  mkdirSync(join(WS, 'sub'), { recursive: true })
  writeFileSync(join(WS, 'a.txt'), 'alpha\n')
  writeFileSync(join(WS, 'b.txt'), 'beta\n')
  writeFileSync(join(WS, 'sub', 'c.txt'), 'gamma\n')

  // ---- official executor: real windows-acl sandbox + local subprocess ----
  let officialSetupError: string | null = null
  try {
    ctx = new Context()
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(LocalSandboxProvider, {})
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: WS })
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(SandboxPwshExecutor, { timeoutMs: 60_000, graceMs: 500 })
    official = ctx.shell
  } catch (error) {
    officialSetupError = msg(error)
  }

  // ---- pool ----
  let poolSetupError: string | null = null
  const options: ShellPoolOptions = {
    dshRoot: DSH_ROOT, pwshPath: PWSH, tempRoot: POOL_TEMP,
    isolation: 'reset', spareTarget: 1, maxBoundPerSession: 1, idleRetentionMs: 60_000,
    maxSessions: 6, maxPoolShells: 24, idleRecycleMs: 3_600_000, sweepIntervalMs: 100,
    startupTimeoutMs: 30_000, commandTimeoutMs: 30_000, pollIntervalMs: 0,
  }
  try {
    pool = new ShellPool(options)
    await pool.activate({ sessionId: 'diff-official-like', workspaceRoot: WS, mode: 'workspace-write' })
    for (let i = 0; i < 300 && pool.stats().ready < 1; i += 1) await sleep(100)
  } catch (error) {
    poolSetupError = msg(error)
  }

  // ---- preflight: both sides must be able to run a simple command ----
  const preflightOff = official === undefined || officialSetupError !== null ? emptyOutcome(`official setup failed: ${officialSetupError}`) : await runOfficial('40+2', 20_000)
  const preflightPool = pool === undefined || poolSetupError !== null ? emptyOutcome(`pool setup failed: ${poolSetupError}`) : await runPool('40+2', 20_000)
  if (preflightOff.error !== null || preflightPool.error !== null) {
    recordResult({ id: 'preflight', status: 'BLOCKED', detail: `official=${evidence(preflightOff)} || pool=${evidence(preflightPool)}` })
  } else {
    record(`PREFLIGHT | official=${evidence(preflightOff)} || pool=${evidence(preflightPool)}`)
    await waitPoolQuiescent()
    baseline = processSnapshot()
    if (baseline === null) record('WARN | orphan baseline unavailable (tasklist.exe and pwsh.exe snapshot both failed)')
    await runCase({ id: 'simple-40plus2', title: 'simple arithmetic', command: '40+2', stderrMode: 'exact' })
    await runCase({ id: 'simple-get-childitem', title: 'directory listing', command: 'Get-ChildItem -Name | Sort-Object', stderrMode: 'exact' })
    await runCase({ id: 'simple-git-rev-parse', title: 'git rev-parse HEAD', command: `git -C ${psq(DSH_ROOT)} rev-parse HEAD`, stderrMode: 'exact' })
    await runCase({
      id: 'grandchild-start-process', title: 'Start-Process grandchild writes after parent returns',
      command: "Start-Process -FilePath cmd.exe -ArgumentList '/c','ping -n 2 127.0.0.1 >nul & echo child-late' -NoNewWindow -PassThru | Out-Null; 'parent-done'",
      stderrMode: 'exact', orphanSettleMs: 1_600, intentional: 'grandchild-output',
    })
    const denyPath = `C:\\Windows\\Temp\\dsh_pool_diff_deny_${RUN_ID}.txt`
    CLEANUP_TARGETS.push(denyPath)
    try { rmSync(denyPath, { force: true }) } catch { /* absent or not writable */ }
    await runCase({
      id: 'deny-outside-write', title: 'write to C:\\Windows\\Temp denied',
      command: `Set-Content -LiteralPath ${psq(denyPath)} -Value 'x'`, stderrMode: 'semantic', stderrIncludes: ['denied', 'access'],
    })
    if (existsSync(denyPath)) { record(`LEAK | deny target exists unexpectedly: ${denyPath}`); try { rmSync(denyPath, { force: true }) } catch { /* report only */ } }
    await runCase({ id: 'timeout-sleep60', title: 'timeout kills Start-Sleep 60 at 200ms', command: 'Start-Sleep -Seconds 60', timeoutMs: 200, stderrMode: 'exact', expectTimedOut: true })
    await runCase({
      id: 'start-process-hidden-no-block', title: 'hidden Start-Process child does not hold stdout/stderr: returns parent-done without waiting for the child',
      command: "Start-Process -FilePath 'C:\\Windows\\System32\\ping.exe' -ArgumentList '-n','2','127.0.0.1' -WindowStyle Hidden; 'parent-done'",
      timeoutMs: 1_500, stderrMode: 'ignore', orphanSettleMs: 1_700,
    })
    await runCase({ id: 'multiline', title: 'multi-line script with LF/CRLF', command: "$a = 1\n$b = 2\r\nif ($a + $b -eq 3) {\n  'multi-ok'\n}", stderrMode: 'exact' })
    await runCase({ id: 'tab', title: 'tab inside and outside strings', command: "$t = \"a`tb\"; $t.Length; $u = 'x\ty'; $u.Length", stderrMode: 'exact' })
    await runCase({ id: 'large-20k', title: '20KB command (below Windows argv limit)', command: `#${'x'.repeat(20_000)}\n'big20-ok'`, stderrMode: 'exact' })
    await runCase({
      id: 'large-120k', title: '120KB command (above Windows 32767-char argv limit; intentional stronger difference)',
      command: `#${'x'.repeat(120_000)}\n'big120-ok'`, stderrMode: 'exact', intentional: 'large-command',
    })
    await runCase({ id: 'error-write-error', title: 'Write-Error gives exit 1 on both', command: "Write-Error 'boom'", stderrMode: 'semantic', stderrIncludes: ['boom'] })
    await runCase({ id: 'error-cmd-exit-7', title: 'native exit code 7 preserved by the pool (official pwsh -Command exits 1)', command: 'cmd /c exit 7', stderrMode: 'exact', intentional: 'exit-code' })
    await concurrentCase()
  }

  // ---- cleanup + facts ----
  const cleanupNotes: string[] = []
  let managedBeforeDispose = new Set<string>()
  if (pool !== undefined) {
    // Let in-flight spare creation complete so every managed pid is captured
    // before disposal; after dispose none of them may survive.
    await waitPoolQuiescent().catch(() => false)
    managedBeforeDispose = poolPids(pool)
    try { await pool.dispose() } catch (error) { cleanupNotes.push(`pool dispose failed: ${msg(error)}`) }
    const tempEntries = existsSync(POOL_TEMP) ? readdirSync(POOL_TEMP) : []
    cleanupNotes.push(`pool disposed; tempRoot entries=${tempEntries.length}`)
  }
  if (ctx !== undefined) {
    try { await ctx.fiber.dispose() } catch (error) { cleanupNotes.push(`official ctx dispose failed: ${msg(error)}`) }
  }
  for (const target of CLEANUP_TARGETS) {
    if (existsSync(target)) { try { rmSync(target, { force: true }) } catch { /* report below */ } }
    cleanupNotes.push(`${target} existsAfter=${existsSync(target)}`)
  }
  await sleep(400)
  if (pool !== undefined) cleanupNotes.push(`pool temp leftover after dispose=${existsSync(POOL_TEMP) ? readdirSync(POOL_TEMP).length : 0}`)
  try { rmSync(RUN_ROOT, { recursive: true, force: true }) } catch (error) { cleanupNotes.push(`run root removal failed: ${msg(error)}`) }
  cleanupNotes.push(`run root removed=${!existsSync(RUN_ROOT)}`)
  record(`CLEANUP | ${cleanupNotes.join(' ; ')}`)

  // Final orphan check after pool.dispose() + official ctx dispose: no managed
  // terminal or other pwsh/cmd/ping process started during this run may remain.
  const finalSnapshot = processSnapshot()
  if (finalSnapshot === null) {
    record('FINAL-ORPHANS | unavailable (tasklist.exe and pwsh.exe snapshot both failed)')
  } else {
    const baselineSet = baseline ?? new Set<string>()
    const managedLeft = [...managedBeforeDispose].filter((entry) => finalSnapshot.has(entry))
    const unmanagedLeft = [...finalSnapshot].filter((entry) => !baselineSet.has(entry) && !managedBeforeDispose.has(entry))
    const allLeft = [...new Set([...managedLeft, ...unmanagedLeft])]
    record(`FINAL-ORPHANS | managedBeforeDispose=${managedBeforeDispose.size} managedLeft=[${managedLeft.join(',')}] unmanagedLeft=[${unmanagedLeft.join(',')}]`)
    recordResult({
      id: 'final-orphans-after-dispose', status: allLeft.length === 0 ? 'PASS' : 'FAIL',
      detail: allLeft.length === 0
        ? `no pool-managed terminal or other new pwsh/cmd/ping process remains after dispose (managedBeforeDispose=${managedBeforeDispose.size})`
        : `processes still alive after dispose: ${allLeft.join(', ')}`,
    })
  }

  const passed = results.filter((entry) => entry.status === 'PASS').length
  const failed = results.filter((entry) => entry.status === 'FAIL').length
  const blocked = results.filter((entry) => entry.status === 'BLOCKED').length
  record(`--- END: ${passed} PASS, ${failed} FAIL, ${blocked} BLOCKED ---`)
  try {
    writeFileSync(join(HERE, 'diff-test.results.json'), JSON.stringify({
      runId: RUN_ID, at: new Date().toISOString(), cwd: process.cwd(), node: process.version, pwsh: PWSH,
      passed, failed, blocked, results, cleanup: cleanupNotes, log: lines,
    }, null, 2))
  } catch (error) {
    record(`WARN | cannot write diff-test.results.json: ${msg(error)}`)
  }
  return blocked > 0 ? 2 : failed > 0 ? 1 : 0
}

let exitCode = 2
try {
  exitCode = await main()
} catch (error) {
  record(`FATAL | ${error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error)}`)
  try { if (pool !== undefined) await pool.dispose() } catch { /* best effort */ }
  try { if (ctx !== undefined) await ctx.fiber.dispose() } catch { /* best effort */ }
  try { rmSync(RUN_ROOT, { recursive: true, force: true }) } catch { /* best effort */ }
}
process.exitCode = exitCode
