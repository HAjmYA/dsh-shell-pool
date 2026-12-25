/**
 * Standalone acceptance tests for the shell pool core and Host entry.
 *
 * Run from the DSH checkout root so tsx resolves the workspace packages used
 * by index.js:
 *   & 'C:\Program Files\nodejs\node.exe' --import tsx/esm `
 *     '..\packages\dsh-shell-pool\core.spec.ts'
 *
 * The script creates all test workspaces and temp roots under
 * `packages/dsh-shell-pool/.tmp-test-*`, kills every shell it started,
 * disposes every pool and removes the run directory before exiting.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ShellPool } from './core.ts'
import type { CommandRecord, CommandRequest, PoolEvent, PoolKey, PoolStats, ShellPoolOptions } from './core.ts'
import { apply, Config, resolveHostConfig } from './index.js'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const DSH_ROOT = fileURLToPath(new URL('../../deepseek-harness', import.meta.url))
const RUN_ROOT = mkdtempSync(join(HERE, '.tmp-test-'))
const RUN_ID = RUN_ROOT.split(/[\\/]/).pop() as string
const NODE = process.execPath
// Explicit executable avoids `where.exe` (execFile pipes are unavailable in
// nested restricted test shells); a normal developer machine has pwsh 7 here.
const PWSH = existsSync('C:\\Program Files\\PowerShell\\7\\pwsh.exe') ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' : 'pwsh'

const results: string[] = []
function record(line: string): void {
  results.push(line)
  console.log(line)
}
function ok(name: string, pass: boolean, detail: string): boolean {
  record(`${pass ? 'PASS' : 'FAIL'} | ${name} | ${detail}`)
  return pass
}
function metric(name: string, detail: string): void {
  record(`METRIC | ${name} | ${detail}`)
}
function section(title: string): void {
  record(`--- ${title} ---`)
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
const psq = (value: string): string => `'${value.replaceAll("'", "''")}'`
const msg = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)] as number
}
function fmt(values: number[]): string {
  return values.map((value) => value.toFixed(1)).join(', ')
}
async function waitFor(label: string, predicate: () => boolean, timeoutMs = 20_000, intervalMs = 25): Promise<void> {
  const deadline = performance.now() + timeoutMs
  for (;;) {
    let matched = false
    try { matched = predicate() } catch { matched = false }
    if (matched) return
    if (performance.now() > deadline) throw new Error(`timeout waiting for ${label}; stats=${JSON.stringify(diagStats())}`)
    await sleep(intervalMs)
  }
}
let lastStats: PoolStats | undefined
function diagStats(): PoolStats | undefined { return lastStats }

interface Tracker {
  pool: ShellPool
  events: PoolEvent[]
  commands: CommandRecord[]
  options: ShellPoolOptions
}

function makePool(tag: string, overrides: ShellPoolOptions, withHooks = true): Tracker {
  const events: PoolEvent[] = []
  const commands: CommandRecord[] = []
  const options: ShellPoolOptions = {
    tempRoot: join(RUN_ROOT, `${tag}-temp`),
    pwshPath: PWSH,
    buffer: 1,
    maxSessions: 2,
    maxPoolShells: 12,
    idleRecycleMs: 120_000,
    sweepIntervalMs: 80,
    pollIntervalMs: 0,
    retryDelayMs: 100,
    ...overrides,
    ...(withHooks
      ? {
          onEvent: (event) => { events.push(event) },
          onCommand: (record) => { commands.push(record) },
        }
      : {}),
  }
  const pool = new ShellPool(options)
  return { pool, events, commands, options }
}

function sessionOf(stats: PoolStats, key: PoolKey) {
  return stats.sessions.find((session) => session.key.sessionId === key.sessionId
    && session.key.workspaceRoot === key.workspaceRoot && session.key.mode === key.mode)
}

async function waitReady(tracker: Tracker, expectedSessions: number, timeoutMs = 25_000): Promise<PoolStats> {
  let ready: PoolStats | undefined
  await waitFor(`ready (expectedSessions=${expectedSessions})`, () => {
    const stats = tracker.pool.stats()
    lastStats = stats
    ready = stats
    return stats.activeSessions === expectedSessions && stats.ready === stats.targetReady && stats.creating === 0
  }, timeoutMs)
  return ready as PoolStats
}

/** Run a command and assert the attribution hooks saw the identical record. */
function claim(tracker: Tracker, outcome: CommandRecord): boolean {
  const index = tracker.commands.indexOf(outcome)
  const eventRecord = tracker.events.some((event) => event.type === 'command' && event.record === outcome)
  if (index >= 0) tracker.commands.splice(index, 1)
  return index >= 0 && eventRecord
}

async function run(tracker: Tracker, request: CommandRequest): Promise<CommandRecord> {
  const outcome = await tracker.pool.execute(request)
  const eventRecord = tracker.events.some((event) => event.type === 'command' && event.record === outcome)
  const hookRecord = tracker.commands.includes(outcome)
  if (!eventRecord || !hookRecord) ok(`attribution wiring ${request.command.slice(0, 40)}`, false, `eventRecord=${eventRecord} hookRecord=${hookRecord}`)
  else claim(tracker, outcome)
  return outcome
}

// ---------------------------------------------------------------------------
// 0. Static config + Host entry shape
// ---------------------------------------------------------------------------
async function staticTests(): Promise<void> {
  section('0. config validation + Host entry (no install, fake Cordis ctx)')
  const defaults = Config({})
  ok('schemastery defaults', typeof defaults.buffer === 'number' && defaults.buffer === 1 && defaults.maxSessions === 8
    && defaults.maxPoolShells === 48 && defaults.isolation === 'reset' && typeof defaults.tempRoot === 'string',
  `buffer=${defaults.buffer} maxSessions=${defaults.maxSessions} maxPoolShells=${defaults.maxPoolShells} isolation=${defaults.isolation} tempRoot=${defaults.tempRoot}`)
  ok('v2 state-machine defaults: idleRetentionMs=60000 spareTarget=2 maxBoundPerSession=1',
    defaults.idleRetentionMs === 60_000 && defaults.spareTarget === 2 && defaults.maxBoundPerSession === 1,
    `idleRetentionMs=${defaults.idleRetentionMs} spareTarget=${defaults.spareTarget} maxBoundPerSession=${defaults.maxBoundPerSession}`)
  let badSpareTarget = ''
  try { Config({ spareTarget: 17 }) } catch (error) { badSpareTarget = msg(error) }
  ok('config rejects spareTarget above 16', badSpareTarget.length > 0, `threw=${badSpareTarget}`)
  let badBound = ''
  try { Config({ maxBoundPerSession: 0 }) } catch (error) { badBound = msg(error) }
  ok('config rejects maxBoundPerSession below 1', badBound.length > 0, `threw=${badBound}`)
  let badRetention = ''
  try { Config({ idleRetentionMs: 10 }) } catch (error) { badRetention = msg(error) }
  ok('config rejects idleRetentionMs below 20', badRetention.length > 0, `threw=${badRetention}`)

  let badBuffer = ''
  try { Config({ buffer: 9 }) } catch (error) { badBuffer = msg(error) }
  ok('config rejects buffer 9', badBuffer.length > 0, `threw=${badBuffer}`)
  let badFraction = ''
  try { Config({ buffer: 1.5 }) } catch (error) { badFraction = msg(error) }
  ok('config rejects non-integer buffer', badFraction.length > 0, `threw=${badFraction}`)
  let badIdle = ''
  try { Config({ idleRecycleMs: 10 }) } catch (error) { badIdle = msg(error) }
  ok('config rejects idleRecycleMs below 50', badIdle.length > 0, `threw=${badIdle}`)
  let badCross = ''
  try { resolveHostConfig({ maxSessions: 8, buffer: 1, maxPoolShells: 10 }) } catch (error) { badCross = msg(error) }
  ok('cross-field maxPoolShells >= maxSessions*(1+buffer)', badCross.includes('maxPoolShells'), `threw=${badCross}`)
  let badCore = ''
  try { new ShellPool({ maxSessions: 8, buffer: 1, maxPoolShells: 10 }) } catch (error) { badCore = msg(error) }
  ok('ShellPool constructor enforces the same cap', badCore.includes('maxPoolShells'), `threw=${badCore}`)

  // Host entry through a fake Cordis ctx: provide + effect + emit.
  const ws = join(RUN_ROOT, 'host-ws')
  mkdirSync(ws, { recursive: true })
  const emitted: Array<{ name: string; arg: unknown }> = []
  const provided: Array<{ name: string; value: unknown }> = []
  let cleanup: (() => Promise<void>) | undefined
  const fakeCtx = {
    provide(name: string, value: unknown) {
      provided.push({ name, value })
      return async () => {}
    },
    effect(execute: () => unknown) {
      cleanup = execute() as () => Promise<void>
      return cleanup
    },
    emit(name: string, ...args: unknown[]) {
      emitted.push({ name, arg: args[0] })
      return true
    },
  }
  apply(fakeCtx, {
    tempRoot: join(RUN_ROOT, 'host-temp'),
    buffer: 0,
    spareTarget: 1,
    maxBoundPerSession: 1,
    idleRetentionMs: 60_000,
    maxSessions: 1,
    maxPoolShells: 4,
    idleRecycleMs: 120_000,
    sweepIntervalMs: 80,
    pwshPath: PWSH,
    dshRoot: DSH_ROOT,
  })
  const service = provided.find((entry) => entry.name === 'shellPool')?.value
  ok('apply provides shellPool and registers one effect', service instanceof ShellPool && typeof cleanup === 'function' && provided.length === 1,
    `provided=${provided.map((entry) => entry.name).join(',')} cleanup=${typeof cleanup}`)
  const fakePool = service as ShellPool
  ok('apply spawns nothing eagerly', fakePool.stats().activeSessions === 0 && fakePool.stats().ready === 0, JSON.stringify(fakePool.stats()))
  const key: PoolKey = { sessionId: 'host-session', workspaceRoot: ws, mode: 'workspace-write' }
  await fakePool.activate(key)
  await waitFor('host pool ready', () => fakePool.stats().ready === 1)
  const hostResult = await fakePool.execute({ ...key, command: '40+2', routing: 'stateless' })
  const emittedCommand = emitted.find((entry) => entry.name === 'shell-pool/command')?.arg
  ok('Host command event carries the attribution record', hostResult.stdout.trim() === '42' && emittedCommand === hostResult,
    `exit=${hostResult.exitCode} stdout=${JSON.stringify(hostResult.stdout)} eventIdentity=${emittedCommand === hostResult}`)
  ok('Host event stream emits pool events', emitted.some((entry) => entry.name === 'shell-pool/event' && (entry.arg as PoolEvent).type === 'shell-leased'),
    `events=${emitted.filter((entry) => entry.name === 'shell-pool/event').length}`)
  await cleanup?.()
  const tempEntries = existsSync(join(RUN_ROOT, 'host-temp')) ? readdirSync(join(RUN_ROOT, 'host-temp')) : []
  ok('fiber cleanup disposes the pool and removes its temp dir', fakePool.stats().activeSessions === 0 && tempEntries.length === 0,
    `active=${fakePool.stats().activeSessions} tempEntries=${tempEntries.length}`)
  const ctxSource = readFileSync(new URL('./index.js', import.meta.url), 'utf8')
  ok('index.js exports function-plugin form only', /export function apply\(/.test(ctxSource) && /export const Config/.test(ctxSource)
    && /export const inject/.test(ctxSource) && !/export default/.test(ctxSource), 'apply + inject + Config, no default export')
  const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { name?: string; private?: boolean; type?: string; dsh?: { bundle?: { patch?: string } } }
  ok('package manifest is bundle-ready', pkg.name === '@local/dsh-shell-pool' && pkg.private === true && pkg.type === 'module' && pkg.dsh?.bundle?.patch === './cordis.patch.yml',
    JSON.stringify({ name: pkg.name, private: pkg.private, type: pkg.type, patch: pkg.dsh?.bundle?.patch }))
  const patch = readFileSync(new URL('./cordis.patch.yml', import.meta.url), 'utf8')
  ok('cordis.patch.yml inserts the plugin row', /insert:/.test(patch) && /@local\/dsh-shell-pool/.test(patch) && /id:\s*dsh-shell-pool/.test(patch), 'insert + name + id present')
}

// ---------------------------------------------------------------------------
// 1. Readiness tracking, refill, destruction, caps, idle recycle, crash repair
// ---------------------------------------------------------------------------
async function readinessTests(): Promise<void> {
  section('1. pool readiness, refill, no-return-to-pool, caps, idle recycle, crash repair')
  const ws = join(RUN_ROOT, 'ready-ws')
  mkdirSync(ws, { recursive: true })
  const tracker = makePool('ready', { buffer: 1, maxSessions: 2, maxPoolShells: 6, idleRecycleMs: 120_000 })
  const { pool, events } = tracker
  const A: PoolKey = { sessionId: 'sess-A', workspaceRoot: ws, mode: 'workspace-write' }
  const B: PoolKey = { sessionId: 'sess-B', workspaceRoot: ws, mode: 'workspace-write' }
  const C: PoolKey = { sessionId: 'sess-C', workspaceRoot: ws, mode: 'workspace-write' }
  try {
    await pool.activate(A)
    let stats = await waitReady(tracker, 1)
    ok('one active session with buffer=1 keeps 2 READY shells', stats.targetReady === 2 && stats.ready === 2 && stats.creating === 0 && stats.sessions[0].readyPids.length === 2,
      `active=${stats.activeSessions} target=${stats.targetReady} ready=${stats.ready} pids=${stats.sessions[0].readyPids.join(',')}`)
    const pidsA = stats.sessions[0].readyPids.slice()
    const tempA = sessionOf(stats, A)?.tempDir ?? ''
    ok('private temp dir exists per session under tempRoot', tempA.startsWith(tracker.options.tempRoot as string) && existsSync(tempA), `tempDir=${tempA}`)

    await pool.activate(B)
    stats = await waitReady(tracker, 2)
    ok('second active session adds its own target shells', stats.targetReady === 4 && stats.ready === 4,
      `active=${stats.activeSessions} target=${stats.targetReady} ready=${stats.ready}`)
    const pidsB = sessionOf(stats, B)?.readyPids ?? []
    ok('keyed shells are disjoint between sessions', pidsA.every((pid) => !pidsB.includes(pid)) && pidsB.length === 2, `A=[${pidsA}] B=[${pidsB}]`)

    let capError = ''
    try { await pool.activate(C) } catch (error) { capError = msg(error) }
    ok('maxSessions rejects a third session without side effects', capError.includes('maxSessions') && pool.stats().activeSessions === 2 && pool.stats().ready === 4,
      `threw=${capError} active=${pool.stats().activeSessions} ready=${pool.stats().ready}`)

    // Lease instantly consumes READY and refills synchronously-in-progress.
    const beforeLease = pool.stats().sessions.find((session) => session.key.sessionId === A.sessionId)?.readyPids.slice() ?? []
    const r1 = await run(tracker, { ...A, command: '40+2', routing: 'stateless' })
    const leasedEvent = events.find((event) => event.type === 'shell-leased' && event.key?.sessionId === 'sess-A')
    const createAfterLease = events.find((event) => event.type === 'shell-creating' && event.key?.sessionId === 'sess-A')
    const firstLeaseIndex = events.findIndex((event) => event.type === 'shell-leased' && event.key?.sessionId === 'sess-A')
    const createBeforeLease = firstLeaseIndex > 0 ? events.slice(0, firstLeaseIndex).reverse().find((event) => event.type === 'shell-creating' && event.key?.sessionId === 'sess-A') : undefined
    ok('lease takes a READY shell and starts refill before announcing the lease', r1.stdout.trim() === '42' && leasedEvent !== undefined && (leasedEvent.creating ?? 0) >= 1 && (leasedEvent.ready ?? 0) === 1 && (leasedEvent.leased ?? 0) === 1,
      `stdout=${JSON.stringify(r1.stdout)} leasedEvent={ready:${leasedEvent?.ready},creating:${leasedEvent?.creating},leased:${leasedEvent?.leased}}`)
    const boundAfterFirst = pool.stats().sessions.find((session) => session.key.sessionId === 'sess-A')?.boundPids ?? []
    ok('claimed spare becomes a bound terminal and stays alive (not destroyed as used)', events.some((event) => event.type === 'shell-destroyed' && event.pid === r1.pid && event.reason === 'used') === false
      && alive(r1.pid as number) && beforeLease.includes(r1.pid as number) && boundAfterFirst.includes(r1.pid as number),
      `leasedPid=${r1.pid} inReadyBefore=${beforeLease.includes(r1.pid as number)} aliveAfter=${alive(r1.pid as number)} boundPids=[${boundAfterFirst.join(',')}]`)
    metric('refill start', `creating events before lease=${createBeforeLease !== undefined} after=${createAfterLease !== undefined}; creating count at lease=${leasedEvent?.creating}`)

    // Ordinary sequential commands reuse the session's bound terminal; the
    // spare target is refilled.
    await waitReady(tracker, 2)
    const r2 = await run(tracker, { ...A, command: '40+2', routing: 'stateless' })
    const leasedPids = events.filter((event) => event.type === 'shell-leased' && event.key?.sessionId === 'sess-A').map((event) => event.pid)
    ok('consecutive ordinary commands reuse the same bound terminal (default maxBoundPerSession=1)', r2.stdout.trim() === '42' && r2.pid === r1.pid && leasedPids.length === 2 && leasedPids.every((pid) => pid === r1.pid),
      `leasedPids=[${leasedPids.join(',')}] r1=${r1.pid} r2=${r2.pid} ready=${pool.stats().ready}`)

    // Crash a READY shell and watch the sweep repair it.
    await waitReady(tracker, 2)
    const beforeCrash = sessionOf(pool.stats(), A)?.readyPids.slice() ?? []
    const victim = beforeCrash[0] as number
    process.kill(victim, 'SIGKILL')
    await waitFor('ready crash repair', () => {
      const statsNow = pool.stats()
      const session = sessionOf(statsNow, A)
      return session !== undefined && session.ready === 2 && session.creating === 0 && !session.readyPids.includes(victim)
    }, 20_000)
    const afterCrash = sessionOf(pool.stats(), A)?.readyPids ?? []
    ok('crashed spare is evicted and replaced immediately', victim !== afterCrash[0] && afterCrash.length === 2
      && events.some((event) => event.type === 'shell-crashed' && event.pid === victim && event.reason === 'dead-spare')
      && events.some((event) => event.type === 'shell-ready' && event.key?.sessionId === 'sess-A' && event.pid !== victim),
    `victim=${victim} before=[${beforeCrash.join(',')}] after=[${afterCrash.join(',')}] crashedEvent=${events.some((event) => event.type === 'shell-crashed' && event.pid === victim)}`)

    // Deactivate B only: A survives, B's processes and temp dir are gone.
    const statsBeforeB = pool.stats()
    const pidsBAll = statsBeforeB.sessions.filter((session) => session.key.sessionId === 'sess-B').flatMap((session) => [...session.readyPids, ...session.leasedPids])
    const tempB = sessionOf(statsBeforeB, B)?.tempDir ?? ''
    await pool.deactivate(B, 'explicit')
    await waitFor('B deactivated', () => pool.stats().activeSessions === 1 && pool.stats().ready === 2)
    stats = pool.stats()
    ok('deactivating B reaps only B (processes + temp dir)', pidsBAll.length === 2 && pidsBAll.every((pid) => !alive(pid)) && !existsSync(tempB) && existsSync(tempA) && stats.ready === 2,
      `Bpids=[${pidsBAll.join(',')}] BallDead=${pidsBAll.every((pid) => !alive(pid))} tempBExists=${existsSync(tempB)} tempAExists=${existsSync(tempA)} active=${stats.activeSessions} ready=${stats.ready}`)

    await pool.deactivate(A, 'explicit')
    await waitFor('all deactivated', () => pool.stats().activeSessions === 0 && pool.stats().ready === 0)
    const leftover = existsSync(tracker.options.tempRoot as string) ? readdirSync(tracker.options.tempRoot as string) : []
    ok('deactivating the last session leaves no shells, temp dirs or leases', events.filter((event) => event.type === 'shell-destroyed').every((event) => event.pid === undefined || !alive(event.pid))
      && !existsSync(tempA) && leftover.length === 0 && pool.stats().leased === 0 && pool.stats().creating === 0,
    `tempRootEntries=${leftover.length} stats=${JSON.stringify(pool.stats())}`)
  } finally {
    await pool.dispose()
  }

  // ---- buffer = 0: refill still starts at lease; concurrent wait is explicit
  const ws0 = join(RUN_ROOT, 'buffer0-ws')
  mkdirSync(ws0, { recursive: true })
  const t0 = makePool('buffer0', { buffer: 0, maxSessions: 1, maxPoolShells: 4, idleRecycleMs: 120_000 })
  const K0: PoolKey = { sessionId: 's0', workspaceRoot: ws0, mode: 'workspace-write' }
  try {
    await t0.pool.activate(K0)
    let st = await waitReady(t0, 1)
    ok('buffer=0 holds exactly one READY shell per active session', st.targetReady === 1 && st.ready === 1, `target=${st.targetReady} ready=${st.ready}`)
    const p1 = await run(t0, { ...K0, command: '40+2', routing: 'stateless' })
    const leaseEv = t0.events.find((event) => event.type === 'shell-leased')
    ok('buffer=0 lease still kicks async refill immediately', p1.stdout.trim() === '42' && (leaseEv?.creating ?? 0) >= 1 && (leaseEv?.leased ?? 0) === 1,
      `leasedEvent={ready:${leaseEv?.ready},creating:${leaseEv?.creating},leased:${leaseEv?.leased}}`)
    await waitReady(t0, 1)
    const p2 = await run(t0, { ...K0, command: '40+2', routing: 'stateless' })
    ok('with buffer=0 the second ordinary command reuses the bound terminal; a spare is ready for the next claim', p2.stdout.trim() === '42' && p2.pid === p1.pid && t0.pool.stats().ready === 1,
      `p1=${p1.pid} p2=${p2.pid} ready=${t0.pool.stats().ready}`)

    // abort while waiting for READY: first command occupies the only shell.
    await waitReady(t0, 1)
    const longFirst = t0.pool.execute({ ...K0, command: "Start-Sleep -Milliseconds 900; 'first'", routing: 'stateless', timeoutMs: 20_000 })
    await sleep(80)
    const ac = new AbortController()
    const waiter = t0.pool.execute({ ...K0, command: "'second'", routing: 'stateless', timeoutMs: 20_000, signal: ac.signal })
    await sleep(100)
    ac.abort()
    const waiterOutcome = await waiter
    const firstOutcome = await longFirst
    ok('aborting a command while it waits for READY does not disturb the lease in flight', waiterOutcome.aborted && !waiterOutcome.completed && waiterOutcome.pid === null
      && firstOutcome.completed && firstOutcome.stdout.trim() === 'first' && t0.commands.includes(waiterOutcome) && t0.commands.includes(firstOutcome),
    `waiter: aborted=${waiterOutcome.aborted} completed=${waiterOutcome.completed} pid=${waiterOutcome.pid} elapsed=${waiterOutcome.elapsedMs.toFixed(0)}ms; first: completed=${firstOutcome.completed} stdout=${JSON.stringify(firstOutcome.stdout)}`)

    // Two concurrent commands both complete; the second explicitly waits for refill.
    await waitReady(t0, 1)
    const both = await Promise.all([
      t0.pool.execute({ ...K0, command: "Start-Sleep -Milliseconds 300; 'c1'", routing: 'stateless', timeoutMs: 20_000 }),
      t0.pool.execute({ ...K0, command: "'c2'", routing: 'stateless', timeoutMs: 20_000 }),
    ])
    ok('concurrency beyond the bound cap completes after an explicit wait on the same bound terminal', both[0].completed && both[1].completed && both[0].stdout.trim() === 'c1' && both[1].stdout.trim() === 'c2'
      && both[1].elapsedMs > 100 && both[0].pid === both[1].pid,
    `c1=${both[0].elapsedMs.toFixed(0)}ms c2=${both[1].elapsedMs.toFixed(0)}ms (c2 waits for the bound terminal) pids=${both[0].pid},${both[1].pid}`)
  } finally {
    await t0.pool.dispose()
  }

  // ---- idle recycling
  const wsI = join(RUN_ROOT, 'idle-ws')
  mkdirSync(wsI, { recursive: true })
  const ti = makePool('idle', { buffer: 0, maxSessions: 1, maxPoolShells: 4, idleRecycleMs: 250, sweepIntervalMs: 50 })
  const KI: PoolKey = { sessionId: 'idle', workspaceRoot: wsI, mode: 'workspace-write' }
  try {
    await ti.pool.activate(KI)
    const st = await waitReady(ti, 1)
    const pid = sessionOf(st, KI)?.readyPids[0] as number
    const tempDir = sessionOf(st, KI)?.tempDir as string
    const activatedAt = performance.now()
    await waitFor('idle recycle', () => ti.pool.stats().activeSessions === 0 && ti.pool.stats().ready === 0, 10_000)
    const idleMs = performance.now() - activatedAt
    ok('idle session is recycled: shells killed, temp removed, active target 0', !alive(pid) && !existsSync(tempDir) && ti.events.some((event) => event.type === 'session-deactivated' && event.reason === 'idle'),
      `idleAfterMs≈${idleMs.toFixed(0)} pid=${pid} alive=${alive(pid)} tempExists=${existsSync(tempDir)}`)
    const reactivated = await run(ti, { ...KI, command: '40+2', routing: 'stateless' })
    ok('execute re-activates an idle-recycled session', reactivated.completed && reactivated.stdout.trim() === '42', `stdout=${JSON.stringify(reactivated.stdout)} elapsed=${reactivated.elapsedMs.toFixed(0)}ms`)
    // A running command must not be recycled even after idleRecycleMs elapses.
    await waitReady(ti, 1)
    const longRun = ti.pool.execute({ ...KI, command: "Start-Sleep -Milliseconds 800; 'idle-long'", routing: 'stateless', timeoutMs: 20_000 })
    await sleep(450)
    const mid = ti.pool.stats()
    const stillActive = mid.activeSessions === 1 && mid.leased === 1
    const longOutcome = await longRun
    ok('in-flight command is not idle-recycled', stillActive && longOutcome.completed && longOutcome.stdout.trim() === 'idle-long',
      `mid: active=${mid.activeSessions} leased=${mid.leased} creating=${mid.creating}; completed=${longOutcome.completed}`)
    await waitFor('post-command idle recycle', () => ti.pool.stats().activeSessions === 0, 10_000)
    ok('session recycles again after the command settles', ti.pool.stats().ready === 0, JSON.stringify(ti.pool.stats()))
  } finally {
    await ti.pool.dispose()
  }
}

// ---------------------------------------------------------------------------
// 2. Main semantics: exit codes, multiline, stdin, purity, stateful routing,
//    attribution, sandbox matrix, cancellation
// ---------------------------------------------------------------------------
async function mainTests(): Promise<void> {
  const mainWs = join(RUN_ROOT, 'main-ws')
  mkdirSync(mainWs, { recursive: true })
  process.env.DSH_POOL_SENTINEL = 'keep-me'
  const tracker = makePool('main', { buffer: 1, maxSessions: 3, maxPoolShells: 12, idleRecycleMs: 120_000, sweepIntervalMs: 100 })
  const { pool, events } = tracker
  const mainKey: PoolKey = { sessionId: 'main', workspaceRoot: mainWs, mode: 'workspace-write' }
  const concKey: PoolKey = { sessionId: 'conc', workspaceRoot: mainWs, mode: 'workspace-write' }
  try {
    await pool.activate(mainKey)
    await waitReady(tracker, 1)

    // ---- exit codes -------------------------------------------------------
    section('2. exit-code aggregation (reset isolation, pooled shells)')
    const exitCases: Array<{ label: string; command: string; exit: number; stdout?: string; stderrIncludes?: string }> = [
      { label: 'identity 40+2 -> 0', command: '40+2', exit: 0, stdout: '42' },
      { label: 'native exit 0', command: 'cmd /c exit 0', exit: 0 },
      { label: 'native exit 7 preserved', command: 'cmd /c exit 7', exit: 7 },
      { label: 'non-terminating Write-Error -> 1', command: "Write-Error 'boom'", exit: 1, stderrIncludes: 'boom' },
      { label: 'non-terminating error then native success -> 1', command: "Write-Error 'soft'; cmd /c exit 0", exit: 1, stderrIncludes: 'soft' },
      { label: 'native 5 then non-terminating error -> 5', command: "cmd /c exit 5; Write-Error 'soft'", exit: 5, stderrIncludes: 'soft' },
      { label: 'non-terminating error then native 6 -> 6', command: "Write-Error 'soft'; cmd /c exit 6", exit: 6, stderrIncludes: 'soft' },
      { label: 'terminating throw -> 1 with EXC on stderr', command: "throw 'fatal'", exit: 1, stderrIncludes: 'EXC' },
      { label: 'ErrorAction Stop -> 1 with EXC on stderr', command: "Write-Error 'stop-here' -ErrorAction Stop", exit: 1, stderrIncludes: 'EXC' },
      { label: 'native stderr with exit 0 is not a failure', command: 'cmd /c "echo oops 1>&2 & exit 0"', exit: 0, stderrIncludes: 'oops' },
      { label: 'empty command -> 0', command: '', exit: 0 },
    ]
    for (const testCase of exitCases) {
      const outcome = await run(tracker, { ...mainKey, command: testCase.command, routing: 'stateless', timeoutMs: 15_000 })
      const stdoutOk = testCase.stdout === undefined || outcome.stdout.trim() === testCase.stdout
      const stderrOk = testCase.stderrIncludes === undefined || outcome.stderr.includes(testCase.stderrIncludes)
      ok(testCase.label, outcome.completed && outcome.exitCode === testCase.exit && stdoutOk && stderrOk && !outcome.timedOut && !outcome.crashed && outcome.routing === 'pool' && outcome.sandbox.denied === false,
        `exit=${outcome.exitCode} completed=${outcome.completed} stdout=${JSON.stringify(outcome.stdout.slice(0, 60))} stderr=${JSON.stringify(outcome.stderr.slice(0, 80))} denied=${outcome.sandbox.denied}`)
    }

    // ---- multi-line framing ----------------------------------------------
    section('3. multi-line / tab / CRLF / oversized frames (base64 single-line protocol)')
    const multi = await run(tracker, { ...mainKey, command: "$a = 1\n$b = 2\r\nif ($a + $b -eq 3) {\n  'multi-ok'\n}", routing: 'stateless', timeoutMs: 15_000 })
    ok('multi-line script with LF and CRLF', multi.completed && multi.exitCode === 0 && multi.stdout.trim() === 'multi-ok', `exit=${multi.exitCode} stdout=${JSON.stringify(multi.stdout)}`)
    const tabbed = await run(tracker, { ...mainKey, command: "$t = \"a`tb\"; if ($t.Length -eq 3) { 'tab-ok' } else { 'tab-bad' }\n# literal tab below\n$u = 'x\ty'\nif ($u.Length -eq 3) { 'tab2-ok' }", routing: 'stateless', timeoutMs: 15_000 })
    ok('tabs inside and outside strings survive framing', tabbed.completed && tabbed.exitCode === 0 && tabbed.stdout.includes('tab-ok') && tabbed.stdout.includes('tab2-ok'), `exit=${tabbed.exitCode} stdout=${JSON.stringify(tabbed.stdout)}`)
    const bigCommand = `#${'x'.repeat(120_000)}\n'big-ok'`
    const big = await run(tracker, { ...mainKey, command: bigCommand, routing: 'stateless', timeoutMs: 20_000 })
    ok('120KB single-line command (larger than pipe buffer) completes', big.completed && big.exitCode === 0 && big.stdout.trim() === 'big-ok', `exit=${big.exitCode} stdout=${JSON.stringify(big.stdout.trim())} commandBytes=${Buffer.byteLength(bigCommand)}`)

    // ---- stdin safety -----------------------------------------------------
    section('4. stdin safety: commands get NUL, protocol lines are never consumed')
    const pause = await run(tracker, { ...mainKey, command: 'cmd /c pause', routing: 'stateless', timeoutMs: 10_000 })
    ok('cmd /c pause returns immediately instead of reading protocol stdin', pause.completed && pause.exitCode === 0 && pause.elapsedMs < 8_000, `exit=${pause.exitCode} elapsed=${pause.elapsedMs.toFixed(0)}ms stdout=${JSON.stringify(pause.stdout.trim())}`)
    const inRead = await run(tracker, { ...mainKey, command: "'read=' + [Console]::In.ReadToEnd().Length", routing: 'stateless', timeoutMs: 10_000 })
    ok('[Console]::In.ReadToEnd() sees EOF (length 0), does not block on protocol pipe', inRead.completed && inRead.exitCode === 0 && inRead.stdout.trim() === 'read=0', `stdout=${JSON.stringify(inRead.stdout)} elapsed=${inRead.elapsedMs.toFixed(0)}ms`)
    const setP = await run(tracker, { ...mainKey, command: "cmd /c \"set /p x=& echo after-set\"", routing: 'stateless', timeoutMs: 10_000 })
    ok('cmd set /p gets EOF and the script continues', setP.completed && setP.exitCode === 0 && setP.stdout.includes('after-set'), `exit=${setP.exitCode} stdout=${JSON.stringify(setP.stdout)}`)
    const afterStdin = await run(tracker, { ...mainKey, command: '40+2', routing: 'stateless', timeoutMs: 10_000 })
    ok('protocol still works after stdin-reading commands', afterStdin.completed && afterStdin.exitCode === 0 && afterStdin.stdout.trim() === '42', `stdout=${JSON.stringify(afterStdin.stdout)}`)

    // ---- purity (reset) ---------------------------------------------------
    section('5. purity: reset isolation (default)')
    await run(tracker, { ...mainKey, command: 'Set-Location C:\\Windows', routing: 'stateless', timeoutMs: 15_000 })
    let r = await run(tracker, { ...mainKey, command: '(Get-Location).ProviderPath', routing: 'stateless', timeoutMs: 15_000 })
    ok('cwd resets to workspace after Set-Location', r.completed && r.exitCode === 0 && (r.stdout.trim().toLowerCase() === mainWs.toLowerCase()), `cwd=${r.stdout.trim()}`)
    await run(tracker, { ...mainKey, command: "$env:DSH_POOL_LEAK = 'x'; $env:Path = 'C:\\gone' + [IO.Path]::PathSeparator + $env:Path", routing: 'stateless', timeoutMs: 15_000 })
    r = await run(tracker, { ...mainKey, command: "'leakEnv=' + [bool](Test-Path Env:\\DSH_POOL_LEAK) + '|pathGone=' + $env:Path.StartsWith('C:\\gone')", routing: 'stateless', timeoutMs: 15_000 })
    ok('added env var and edited PATH do not leak', r.completed && r.exitCode === 0 && r.stdout.trim() === 'leakEnv=False|pathGone=False', `stdout=${JSON.stringify(r.stdout)}`)
    await run(tracker, { ...mainKey, command: "Remove-Item Env:\\DSH_POOL_SENTINEL -ErrorAction SilentlyContinue; if (Test-Path Env:\\DSH_POOL_SENTINEL) { 'STILL' } else { 'REMOVED' }", routing: 'stateless', timeoutMs: 15_000 })
    r = await run(tracker, { ...mainKey, command: "'sentinel=' + $env:DSH_POOL_SENTINEL", routing: 'stateless', timeoutMs: 15_000 })
    ok('deleted initial env var is restored from snapshot', r.completed && r.exitCode === 0 && r.stdout.trim() === 'sentinel=keep-me', `stdout=${JSON.stringify(r.stdout)}`)
    await run(tracker, { ...mainKey, command: "$leakvar = 7; function leakfn { 'x' }; Set-Alias leakal Get-ChildItem; 'defined'", routing: 'stateless', timeoutMs: 15_000 })
    r = await run(tracker, { ...mainKey, command: "if ((Test-Path variable:leakvar) -or (Get-Command leakfn -ErrorAction Ignore) -or (Get-Command leakal -ErrorAction Ignore)) { 'LEAK' } else { 'CLEAN' }", routing: 'stateless', timeoutMs: 15_000 })
    ok('variables, functions and aliases do not leak across commands', r.completed && r.exitCode === 0 && r.stdout.trim() === 'CLEAN', `stdout=${JSON.stringify(r.stdout)}`)
    r = await run(tracker, { ...mainKey, command: "'after-purity=' + (40+2)", routing: 'stateless', timeoutMs: 15_000 })
    ok('shell remains usable and clean after purity checks', r.completed && r.exitCode === 0 && r.stdout.trim() === 'after-purity=42' && r.sandbox.denied === false, `stdout=${JSON.stringify(r.stdout)}`)

    // ---- stateful vs ordinary on bound terminals -------------------------
    section('6. stateful declaration keeps state on the bound terminal; ordinary commands never reuse it')
    const stStats0 = pool.stats()
    const readyPidsBefore = stStats0.sessions.find((session) => session.key.sessionId === 'main')?.readyPids ?? []
    const s1 = await run(tracker, { ...mainKey, command: "New-Item -ItemType Directory -Path 'state-dir' -Force | Out-Null; Set-Location 'state-dir'; $env:DSH_STATE = 'yes'; $st = 41; 'set-ok'", timeoutMs: 20_000 })
    ok('omitted routing defaults to a stateful command on a bound terminal claimed from the spare pool', s1.routing === 'stateful' && s1.stateful && s1.completed && s1.exitCode === 0 && s1.stdout.trim() === 'set-ok'
      && s1.pid !== null && !readyPidsBefore.includes(s1.pid) && s1.isolation === 'stateful' && s1.stateReset === false,
    `routing=${s1.routing} pid=${s1.pid} readyPidsBefore=[${readyPidsBefore}] stateReset=${s1.stateReset}`)
    const sfPid = s1.pid as number
    const stStats1 = pool.stats()
    ok('stateful command is tracked as the session bound terminal: spares stay at target and bound pid is reported', stStats1.stateful === 1 && stStats1.bound === 1 && stStats1.ready === stStats1.targetReady && stStats1.sessions.find((session) => session.key.sessionId === 'main')?.statefulPid === sfPid,
      `stateful=${stStats1.stateful} bound=${stStats1.bound} ready=${stStats1.ready} target=${stStats1.targetReady} statefulPid=${sessionOf(stStats1, mainKey)?.statefulPid}`)
    const s2 = await run(tracker, { ...mainKey, command: "'leaf=' + (Split-Path -Leaf (Get-Location).Path) + '|env=' + $env:DSH_STATE + '|st=' + ($st + 1)", routing: 'stateful', timeoutMs: 15_000 })
    ok('cwd, env and variables persist across consecutive stateful commands on the same bound pid', s2.completed && s2.exitCode === 0 && s2.stdout.trim() === 'leaf=state-dir|env=yes|st=42' && s2.pid === sfPid && s2.stateReset === false,
      `stdout=${JSON.stringify(s2.stdout)} pid=${s2.pid} samePid=${s2.pid === sfPid}`)
    const s5 = await run(tracker, { ...mainKey, command: "Write-Error 'sf-soft'", routing: 'stateful', timeoutMs: 15_000 })
    const s6 = await run(tracker, { ...mainKey, command: "'still=' + ($st + 1)", routing: 'stateful', timeoutMs: 15_000 })
    ok('stateful exit-code aggregation works and state survives a soft failure on the same pid', s5.exitCode === 1 && s5.stderr.includes('sf-soft') && s5.pid === sfPid && s6.stdout.trim() === 'still=42' && s6.pid === sfPid,
      `softExit=${s5.exitCode} softPid=${s5.pid} nextStdout=${JSON.stringify(s6.stdout)} nextPid=${s6.pid}`)
    const sfStdin = await run(tracker, { ...mainKey, command: "'sfread=' + [Console]::In.ReadToEnd().Length", routing: 'stateful', timeoutMs: 10_000 })
    const sfAfterRead = await run(tracker, { ...mainKey, command: "'afterread=' + ($st + 1)", routing: 'stateful', timeoutMs: 10_000 })
    ok('bound REPL stdin is NUL: [Console]::In sees EOF and protocol/state continue', sfStdin.completed && sfStdin.exitCode === 0 && sfStdin.stdout.trim() === 'sfread=0' && sfAfterRead.completed && sfAfterRead.stdout.trim() === 'afterread=42' && sfAfterRead.pid === sfPid,
      `read=${JSON.stringify(sfStdin.stdout)} next=${JSON.stringify(sfAfterRead.stdout)} pid=${sfAfterRead.pid}`)
    // An ordinary command must not reuse the stateful terminal: the pool
    // retires it (whole tree) and claims a fresh spare, so the ordinary command
    // sees neither the stateful cwd/env nor its variables.
    const sOrd = await run(tracker, { ...mainKey, command: "'plain=' + (Get-Location).ProviderPath + '|env=' + [bool](Test-Path Env:\\DSH_STATE) + '|var=' + [bool](Get-Variable st -ErrorAction Ignore) + '|leaf=' + (Split-Path -Leaf (Get-Location).Path)", routing: 'stateless', timeoutMs: 20_000 })
    ok('ordinary command after a stateful command retires the stateful terminal and runs clean on a fresh spare', sOrd.routing === 'pool' && sOrd.isolation === 'reset' && sOrd.completed && sOrd.exitCode === 0
      && sOrd.stdout.trim() === `plain=${mainWs}|env=False|var=False|leaf=main-ws` && sOrd.pid !== sfPid
      && events.some((event) => event.type === 'shell-destroyed' && event.pid === sfPid && event.reason === 'stateful-state')
      && !alive(sfPid),
    `stdout=${JSON.stringify(sOrd.stdout)} routing=${sOrd.routing} pid=${sOrd.pid} statefulPid=${sfPid} statefulAlive=${alive(sfPid)}`)
    const ordPid = sOrd.pid as number
    const sAfter = await run(tracker, { ...mainKey, command: "'alive=' + (Test-Path variable:st) + '|env=' + [bool](Test-Path Env:\\DSH_STATE) + '|pid=' + $PID", routing: 'unknown', timeoutMs: 20_000 })
    ok("stateful 'unknown' after an ordinary command reuses the clean bound pid, reports stateReset and the retired state is gone", sAfter.routing === 'stateful' && sAfter.pid === ordPid && sAfter.stateReset === true && sAfter.completed
      && sAfter.stdout.trim().startsWith('alive=False') && sAfter.stdout.includes('env=False'),
    `stdout=${JSON.stringify(sAfter.stdout)} stateReset=${sAfter.stateReset} pid=${sAfter.pid} ordPid=${ordPid}`)
    await run(tracker, { ...mainKey, command: '$marker = 99; $st = 41', routing: 'stateful', timeoutMs: 15_000 })
    const sfPid2 = sAfter.pid as number
    const crash = await run(tracker, { ...mainKey, command: 'exit 7', routing: 'stateful', timeoutMs: 15_000 })
    ok('exit inside a stateful command crashes that shell (not a completed command)', crash.completed === false && crash.crashed && crash.exitCode === null && crash.pid === sfPid2,
      `completed=${crash.completed} crashed=${crash.crashed} exit=${crash.exitCode} crashExitCode=${crash.crashExitCode}`)
    const s7 = await run(tracker, { ...mainKey, command: "'alive=' + (Test-Path variable:st) + '|pid=' + $PID", routing: 'stateful', timeoutMs: 20_000 })
    ok('next stateful command after crash gets a spare terminal, reports stateReset, prior state is gone', s7.completed && s7.exitCode === 0 && s7.stateReset === true && s7.pid !== sfPid2 && s7.stdout.trim().startsWith('alive=False'),
      `stdout=${JSON.stringify(s7.stdout)} stateReset=${s7.stateReset} newPid=${s7.pid} oldPid=${sfPid2}`)
    const sfPid3 = s7.pid as number
    await run(tracker, { ...mainKey, command: '$marker = 99', routing: 'stateful', timeoutMs: 15_000 })
    const sfTimeout = await run(tracker, { ...mainKey, command: 'Start-Sleep -Seconds 30', routing: 'stateful', timeoutMs: 900 })
    ok('stateful command timeout is classified, reports exit 1 (official pwsh-local timeout semantics) and kills that bound terminal (whole Job tree)', sfTimeout.timedOut && !sfTimeout.completed && sfTimeout.exitCode === 1 && sfTimeout.pid === sfPid3
      && events.some((event) => event.type === 'shell-destroyed' && event.pid === sfPid3 && event.reason === 'timeout') && !alive(sfPid3),
    `timedOut=${sfTimeout.timedOut} completed=${sfTimeout.completed} elapsed=${sfTimeout.elapsedMs.toFixed(0)}ms alive=${alive(sfPid3)}`)
    const s8 = await run(tracker, { ...mainKey, command: "'marker=' + (Test-Path variable:marker)", routing: 'stateful', timeoutMs: 20_000 })
    ok('bound terminal after timeout is a fresh spare (stateReset, marker gone)', s8.completed && s8.stateReset === true && s8.pid !== sfPid3 && s8.stdout.trim() === 'marker=False',
      `stdout=${JSON.stringify(s8.stdout)} stateReset=${s8.stateReset} pid=${s8.pid}`)
    await waitReady(tracker, 1)

    // ---- attribution ------------------------------------------------------
    section('7. per-command attribution: hooks, identity, concurrent sessions')
    await pool.activate(concKey)
    await waitReady(tracker, 2)
    const jobs: Array<{ request: CommandRequest; tag: string }> = []
    for (const [session, prefix, key] of [['main', 'A', mainKey], ['conc', 'B', concKey]] as const) {
      for (let i = 1; i <= 3; i += 1) {
        const tag = `${prefix}${i}`
        jobs.push({ tag, request: { ...key, command: `Start-Sleep -Milliseconds ${40 + i * 50}; '${tag}-OUT'; [Console]::Error.WriteLine('${tag}-ERR')`, routing: 'stateless', timeoutMs: 25_000 } })
      }
      void session
    }
    const outcomes = await Promise.all(jobs.map((job) => pool.execute(job.request)))
    let attributionOk = true
    let attributionDetail = ''
    for (let index = 0; index < outcomes.length; index += 1) {
      const outcome = outcomes[index] as CommandRecord
      const job = jobs[index] as { tag: string; request: CommandRequest }
      const ownSession = job.tag.startsWith('A') ? 'main' : 'conc'
      const otherPrefix = job.tag.startsWith('A') ? 'B' : 'A'
      const noCross = !outcome.stdout.includes(`${otherPrefix}1-OUT`) && !outcome.stdout.includes(`${otherPrefix}2-OUT`) && !outcome.stdout.includes(`${otherPrefix}3-OUT`)
        && !outcome.stderr.includes(`${otherPrefix}1-ERR`) && !outcome.stderr.includes(`${otherPrefix}2-ERR`) && !outcome.stderr.includes(`${otherPrefix}3-ERR`)
      const good = outcome.completed && outcome.exitCode === 0 && outcome.stdout.includes(`${job.tag}-OUT`) && outcome.stderr.includes(`${job.tag}-ERR`)
        && outcome.sessionId === ownSession && noCross && tracker.commands.includes(outcome)
      if (!good) {
        attributionOk = false
        attributionDetail += `[${job.tag} session=${outcome.sessionId} exit=${outcome.exitCode} out=${JSON.stringify(outcome.stdout.slice(0, 40))} err=${JSON.stringify(outcome.stderr.slice(0, 40))} hook=${tracker.commands.includes(outcome)}]`
      }
    }
    const pidSet = new Set(outcomes.map((outcome) => outcome.pid))
    const mainPids = new Set(outcomes.filter((outcome) => outcome.sessionId === 'main').map((outcome) => outcome.pid))
    const concPids = new Set(outcomes.filter((outcome) => outcome.sessionId === 'conc').map((outcome) => outcome.pid))
    ok('6 concurrent commands across 2 sessions: each stdout/stderr/exit is attributed to its issuer; each session serializes on its one bound terminal',
      attributionOk && pidSet.size === 2 && mainPids.size === 1 && concPids.size === 1 && mainPids.has(outcomes[0].pid) && !concPids.has(outcomes[0].pid),
      `allTagged=${attributionOk} distinctPids=${pidSet.size} mainPids=${mainPids.size} concPids=${concPids.size} ${attributionDetail}`)
    for (const outcome of outcomes) {
      const index = tracker.commands.indexOf(outcome)
      if (index >= 0) tracker.commands.splice(index, 1)
    }
    const hookSessionCount = new Map<string, number>()
    for (const outcome of outcomes) hookSessionCount.set(outcome.sessionId, (hookSessionCount.get(outcome.sessionId) ?? 0) + 1)
    ok('hook records carry the issuing sessionId', hookSessionCount.get('main') === 3 && hookSessionCount.get('conc') === 3, JSON.stringify(Object.fromEntries(hookSessionCount)))
    // pooled shell used by a stateful session id must still be keyed separately
    ok('pool keys include sessionId, workspaceRoot and mode', mainKey.workspaceRoot === concKey.workspaceRoot && mainKey.sessionId !== concKey.sessionId
      && pool.stats().sessions.length === 2, `sessions=${pool.stats().sessions.map((session) => session.key.sessionId).join(',')}`)

    // ---- sandbox matrix ---------------------------------------------------
    section('8. sandbox matrix (kernel-enforced writes, deny classification, temp isolation, read-only)')
    const winTemp = join('C:\\Windows\\Temp', `dsh_pool_deny_${RUN_ID}.txt`)
    const userFile = join('C:\\Users\\Night', `dsh_pool_deny_${RUN_ID}.txt`)
    const rootDir = join('C:\\', `dsh_pool_deny_dir_${RUN_ID}`)
    const ambientFile = join(tmpdir(), `dsh_pool_ambient_${RUN_ID}.txt`)
    const outsideFile = join(RUN_ROOT, `outside_${RUN_ID}.txt`)
    const outsideNative = join(RUN_ROOT, `outside_native_${RUN_ID}.txt`)
    const outsideNode = join(RUN_ROOT, `outside_node_${RUN_ID}.txt`)
    const denyPaths = [winTemp, userFile, rootDir, ambientFile, outsideFile, outsideNative, outsideNode]

    let wsWrite = await run(tracker, { ...mainKey, command: "Set-Content -LiteralPath 'ws-ok.txt' -Value 'workspace-ok'; Get-Content -LiteralPath 'ws-ok.txt'", routing: 'stateless', timeoutMs: 15_000 })
    ok('workspace root write + read back', wsWrite.completed && wsWrite.exitCode === 0 && wsWrite.stdout.trim() === 'workspace-ok' && wsWrite.sandbox.denied === false && existsSync(join(mainWs, 'ws-ok.txt')),
      `exit=${wsWrite.exitCode} stdout=${JSON.stringify(wsWrite.stdout)} fileExists=${existsSync(join(mainWs, 'ws-ok.txt'))}`)
    const wsNested = await run(tracker, { ...mainKey, command: "New-Item -ItemType Directory -Path 'nested/deep' -Force | Out-Null; Set-Content -LiteralPath 'nested/deep/x.txt' -Value 'n'; Test-Path -LiteralPath 'nested/deep/x.txt'", routing: 'stateless', timeoutMs: 15_000 })
    ok('nested workspace write', wsNested.completed && wsNested.exitCode === 0 && wsNested.stdout.trim() === 'True' && existsSync(join(mainWs, 'nested', 'deep', 'x.txt')), `exit=${wsNested.exitCode} stdout=${JSON.stringify(wsNested.stdout)}`)

    const mainStats = pool.stats()
    const mainTemp = sessionOf(mainStats, mainKey)?.tempDir as string
    const concTemp = sessionOf(mainStats, concKey)?.tempDir as string
    const tempWrite = await run(tracker, { ...mainKey, command: "'TEMP=' + $env:TEMP; Set-Content -LiteralPath (Join-Path $env:TEMP 'tmp-ok.txt') -Value 'temp-ok'; Get-Content -LiteralPath (Join-Path $env:TEMP 'tmp-ok.txt')", routing: 'stateless', timeoutMs: 15_000 })
    const tempLines = tempWrite.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0)
    ok('private per-session TEMP is used and writable', tempWrite.completed && tempWrite.exitCode === 0 && tempLines[0]?.toLowerCase() === `temp=${mainTemp}`.toLowerCase() && tempLines.includes('temp-ok')
      && existsSync(join(mainTemp, 'tmp-ok.txt')),
    `TEMP line=${tempLines[0]} sessionTemp=${mainTemp} fileExists=${existsSync(join(mainTemp, 'tmp-ok.txt'))}`)
    ok('each session gets a distinct private temp dir', mainTemp !== concTemp && mainTemp.length > 0 && concTemp.length > 0 && existsSync(concTemp), `main=${mainTemp} conc=${concTemp}`)

    const denyCases: Array<{ label: string; command: string; path: string; expectDenied: boolean }> = [
      { label: 'Windows Temp dir write denied', command: `Set-Content -LiteralPath ${psq(winTemp)} -Value 'x'`, path: winTemp, expectDenied: true },
      { label: 'user profile .NET WriteAllText denied', command: `[IO.File]::WriteAllText(${psq(userFile)}, 'x')`, path: userFile, expectDenied: true },
      { label: 'drive-root directory create denied', command: `New-Item -ItemType Directory -Path ${psq(rootDir)} | Out-Null`, path: rootDir, expectDenied: true },
      { label: 'ambient temp write denied', command: `Set-Content -LiteralPath ${psq(ambientFile)} -Value 'x'`, path: ambientFile, expectDenied: true },
      { label: 'bundle run-root (outside ws) write denied', command: `Set-Content -LiteralPath ${psq(outsideFile)} -Value 'x'`, path: outsideFile, expectDenied: true },
      { label: 'native cmd redirection denied (kernel)', command: `cmd /c "echo x > ${outsideNative}"`, path: outsideNative, expectDenied: true },
      { label: 'native node fs.writeFileSync denied (kernel)', command: `$env:DSH_POOL_TARGET = '${outsideNode.replaceAll('\\', '/')}'; & ${psq(NODE)} --input-type=commonjs -e "require('node:fs').writeFileSync(process.env.DSH_POOL_TARGET,'x')"`, path: outsideNode, expectDenied: true },
    ]
    for (const testCase of denyCases) {
      const outcome = await run(tracker, { ...mainKey, command: testCase.command, routing: 'stateless', timeoutMs: 20_000 })
      const existsAfter = existsSync(testCase.path)
      const pass = outcome.completed && outcome.exitCode !== 0 && outcome.sandbox.denied === true && outcome.sandbox.mode === 'workspace-write' && !existsAfter
      ok(testCase.label, pass, `exit=${outcome.exitCode} denied=${outcome.sandbox.denied} fileExistsAfter=${existsAfter} stderr=${JSON.stringify(outcome.stderr.slice(0, 110))}`)
      if (existsAfter) {
        try { rmSync(testCase.path, { recursive: true, force: true }); outcome.error = 'unexpected file existed after deny; removed by test' } catch { /* report only */ }
      }
    }
    const ordinaryNative = await run(tracker, { ...mainKey, command: 'cmd /c exit 3', routing: 'stateless', timeoutMs: 15_000 })
    const ordinaryCmdlet = await run(tracker, { ...mainKey, command: "Write-Error 'ordinary'", routing: 'stateless', timeoutMs: 15_000 })
    ok('ordinary failures are not classified as denials', ordinaryNative.exitCode === 3 && ordinaryNative.sandbox.denied === false && ordinaryCmdlet.exitCode === 1 && ordinaryCmdlet.sandbox.denied === false,
      `native exit=${ordinaryNative.exitCode} denied=${ordinaryNative.sandbox.denied}; cmdlet exit=${ordinaryCmdlet.exitCode} denied=${ordinaryCmdlet.sandbox.denied}`)
    const readOutside = await run(tracker, { ...mainKey, command: "Get-Content -LiteralPath 'C:\\Windows\\System32\\drivers\\etc\\hosts' -TotalCount 1", routing: 'stateless', timeoutMs: 15_000 })
    ok('reads outside the workspace remain allowed', readOutside.completed && readOutside.exitCode === 0 && readOutside.stdout.trim().length > 0, `exit=${readOutside.exitCode} stdout=${JSON.stringify(readOutside.stdout.slice(0, 60))}`)

    // session-scoped temp capability: conc cannot write main's private temp.
    const mainTempFile = join(mainTemp, 'only-main.txt')
    const mainTempSetup = await run(tracker, { ...mainKey, command: `Set-Content -LiteralPath ${psq(mainTempFile)} -Value 'main-only'`, routing: 'stateless', timeoutMs: 15_000 })
    const concIntoTemp = await run(tracker, { ...concKey, command: `Set-Content -LiteralPath ${psq(join(mainTemp, 'from-conc.txt'))} -Value 'x'`, routing: 'stateless', timeoutMs: 15_000 })
    const concReadTemp = await run(tracker, { ...concKey, command: `if (Test-Path -LiteralPath ${psq(mainTempFile)}) { Get-Content -LiteralPath ${psq(mainTempFile)} -ErrorAction SilentlyContinue } else { 'MISSING' }`, routing: 'stateless', timeoutMs: 15_000 })
    ok("another session's private temp is not writable", mainTempSetup.exitCode === 0 && existsSync(mainTempFile) && concIntoTemp.exitCode !== 0 && concIntoTemp.sandbox.denied === true && !existsSync(join(mainTemp, 'from-conc.txt')),
      `concWrite exit=${concIntoTemp.exitCode} denied=${concIntoTemp.sandbox.denied} created=${existsSync(join(mainTemp, 'from-conc.txt'))}`)
    metric('cross-session temp read observation', `conc reading main's temp -> exit=${concReadTemp.exitCode} stdout=${JSON.stringify(concReadTemp.stdout.trim())} stderr=${JSON.stringify(concReadTemp.stderr.slice(0, 80))}`)
    const concOwnTemp = await run(tracker, { ...concKey, command: "Set-Content -LiteralPath (Join-Path $env:TEMP 'conc-ok.txt') -Value 'c'; Get-Content -LiteralPath (Join-Path $env:TEMP 'conc-ok.txt')", routing: 'stateless', timeoutMs: 15_000 })
    const concWs = await run(tracker, { ...concKey, command: "Set-Content -LiteralPath 'conc-ws.txt' -Value 'cw'; Get-Content -LiteralPath 'conc-ws.txt'", routing: 'stateless', timeoutMs: 15_000 })
    ok("session writes work in its own temp and the shared workspace grant", concOwnTemp.exitCode === 0 && concOwnTemp.stdout.trim() === 'c' && existsSync(join(concTemp, 'conc-ok.txt')) && concWs.exitCode === 0 && existsSync(join(mainWs, 'conc-ws.txt')),
      `ownTemp exit=${concOwnTemp.exitCode} exists=${existsSync(join(concTemp, 'conc-ok.txt'))}; concWs exit=${concWs.exitCode}`)

    // read-only key: same sessionId + workspace, different mode -> separate session.
    const roKey: PoolKey = { sessionId: 'main', workspaceRoot: mainWs, mode: 'read-only' }
    await pool.activate(roKey)
    const roReady = await waitReady(tracker, 3)
    ok('mode is part of the key: read-only creates a separate session from workspace-write', roReady.activeSessions === 3 && sessionOf(roReady, roKey)?.tempDir === null && sessionOf(roReady, mainKey)?.tempDir !== null,
      `active=${roReady.activeSessions} roTemp=${String(sessionOf(roReady, roKey)?.tempDir)} rwTemp=${String(sessionOf(roReady, mainKey)?.tempDir)}`)
    const roWrite = await run(tracker, { ...roKey, command: "Set-Content -LiteralPath 'ro.txt' -Value 'x'", routing: 'stateless', timeoutMs: 15_000 })
    ok('read-only mode denies workspace writes (kernel)', roWrite.completed && roWrite.exitCode !== 0 && roWrite.sandbox.mode === 'read-only' && roWrite.sandbox.denied === true && roWrite.sandbox.enforcement === 'partial' && !existsSync(join(mainWs, 'ro.txt')),
      `exit=${roWrite.exitCode} denied=${roWrite.sandbox.denied} enforcement=${roWrite.sandbox.enforcement} fileExists=${existsSync(join(mainWs, 'ro.txt'))} stderr=${JSON.stringify(roWrite.stderr.slice(0, 100))}`)
    const roRead = await run(tracker, { ...roKey, command: "Get-Content -LiteralPath 'ws-ok.txt'", routing: 'stateless', timeoutMs: 15_000 })
    ok('read-only mode can still read the workspace', roRead.completed && roRead.exitCode === 0 && roRead.stdout.trim() === 'workspace-ok', `exit=${roRead.exitCode} stdout=${JSON.stringify(roRead.stdout)}`)
    const roMulti = await run(tracker, { ...roKey, command: "$a = 1\n$b = 2\nif ($a + $b -eq 3) { 'ro-multi-ok' }", routing: 'stateless', timeoutMs: 15_000 })
    ok('read-only one-shot handles multi-line commands in ConstrainedLanguage', roMulti.completed && roMulti.exitCode === 0 && roMulti.stdout.trim() === 'ro-multi-ok' && roMulti.isolation === 'oneshot',
      `exit=${roMulti.exitCode} stdout=${JSON.stringify(roMulti.stdout)} isolation=${roMulti.isolation}`)
    const roPause = await run(tracker, { ...roKey, command: 'cmd /c pause', routing: 'stateless', timeoutMs: 10_000 })
    ok('read-only one-shot stdin is at EOF (cmd /c pause returns)', roPause.completed && roPause.exitCode === 0 && roPause.elapsedMs < 8_000, `exit=${roPause.exitCode} elapsed=${roPause.elapsedMs.toFixed(0)}ms stdout=${JSON.stringify(roPause.stdout.trim())}`)
    const roUnicode = await run(tracker, { ...roKey, command: "'中文-ok'", routing: 'stateless', timeoutMs: 15_000 })
    ok('read-only one-shot preserves non-ASCII command text and output on this host', roUnicode.completed && roUnicode.exitCode === 0 && roUnicode.stdout.includes('中文-ok'),
      `exit=${roUnicode.exitCode} stdout=${JSON.stringify(roUnicode.stdout)}`)
    metric('read-only one-shot latency', `roMulti=${roMulti.elapsedMs.toFixed(0)}ms roPause=${roPause.elapsedMs.toFixed(0)}ms roUnicode=${roUnicode.elapsedMs.toFixed(0)}ms (pwsh initialization is paid at lease; READY means process created and awaiting its script)`)
    const roTemp = await run(tracker, { ...roKey, command: "'TEMP=' + $env:TEMP", routing: 'stateless', timeoutMs: 15_000 })
    metric('read-only TEMP', roTemp.stdout.trim())
    let roStatefulError = ''
    try { await pool.execute({ ...roKey, command: '40+2', timeoutMs: 15_000 }) } catch (error) { roStatefulError = msg(error) }
    ok('read-only stateful routing fails closed before any stateful shell is created', roStatefulError.includes('read-only') && roStatefulError.includes('stateful') && sessionOf(pool.stats(), roKey)?.statefulPid === null,
      `threw=${roStatefulError.slice(0, 180)} statefulPid=${String(sessionOf(pool.stats(), roKey)?.statefulPid)}`)

    // deactivate main's workspace-write key: temp removed, conc/ro survive, standing workspace ACE stays.
    const acl = await import(pathToFileURL(join(DSH_ROOT, 'packages/sandbox/sandbox-windows-acl/src/index.ts')).href)
    const wsSid = acl.workspaceWriteSid(mainWs) as string
    await pool.deactivate(mainKey, 'explicit')
    await waitReady(tracker, 2)
    const icaclsAfter = execFileSync('icacls', [mainWs], { encoding: 'utf8', windowsHide: true })
    ok('deactivating main removes its temp dir and keeps the standing workspace ACE for other sessions', !existsSync(mainTemp) && existsSync(concTemp) && icaclsAfter.includes(wsSid),
      `mainTempExists=${existsSync(mainTemp)} concTempExists=${existsSync(concTemp)} wsAcePresent=${icaclsAfter.includes(wsSid)}`)
    const concAfterMain = await run(tracker, { ...concKey, command: "Set-Content -LiteralPath 'conc-after-main.txt' -Value 'ok'; Get-Content -LiteralPath 'conc-after-main.txt'", routing: 'stateless', timeoutMs: 15_000 })
    ok('remaining session still writes the workspace after main is reaped', concAfterMain.exitCode === 0 && concAfterMain.stdout.trim() === 'ok', `exit=${concAfterMain.exitCode} stdout=${JSON.stringify(concAfterMain.stdout)}`)
    await pool.deactivate(roKey, 'explicit')
    await waitReady(tracker, 1)

    // ---- cancellation / timeout -------------------------------------------
    section('9. cancellation and timeout kill the whole Job tree; pool recovers')
    const pingOut = join(mainWs, 'ping-abort.out')
    const abortPidFile = join(mainWs, 'abort-child.pid')
    const ac = new AbortController()
    const abortPidPromise = (async (): Promise<number> => {
      await waitFor('abort child pid file', () => existsSync(abortPidFile) && readFileSync(abortPidFile, 'utf8').trim().length > 0, 15_000)
      return Number.parseInt(readFileSync(abortPidFile, 'utf8').trim(), 10)
    })()
    const abortPromise = pool.execute({
      ...concKey,
      routing: 'stateless',
      timeoutMs: 30_000,
      signal: ac.signal,
      command: `$p = Start-Process -FilePath 'C:\\Windows\\System32\\ping.exe' -ArgumentList '-n','30','127.0.0.1' -PassThru -WindowStyle Hidden -RedirectStandardOutput ${psq(pingOut)}; Set-Content -LiteralPath 'abort-child.pid' -Value $p.Id; $p.WaitForExit()`,
    })
    const abortChild = await abortPidPromise
    const childAliveBefore = alive(abortChild)
    const midStats = pool.stats()
    ac.abort()
    const aborted = await abortPromise
    await waitFor('aborted tree gone', () => !alive(abortChild), 8_000)
    const abortAttributed = claim(tracker, aborted)
    ok('abort terminates the REPL and its native grandchild', aborted.aborted && !aborted.completed && aborted.exitCode === null && childAliveBefore && !alive(abortChild) && !alive(aborted.pid as number)
      && events.some((event) => event.type === 'shell-destroyed' && event.pid === aborted.pid && event.reason === 'aborted') && abortAttributed,
    `aborted=${aborted.aborted} completed=${aborted.completed} childPid=${abortChild} aliveBefore=${childAliveBefore} aliveAfter=${alive(abortChild)} replAlive=${alive(aborted.pid as number)} elapsed=${aborted.elapsedMs.toFixed(0)}ms midLeased=${midStats.leased} attributed=${abortAttributed}`)
    await waitReady(tracker, 1)
    const afterAbort = await run(tracker, { ...concKey, command: '40+2', routing: 'stateless', timeoutMs: 20_000 })
    ok('pool serves a new READY shell after abort', afterAbort.completed && afterAbort.exitCode === 0 && afterAbort.stdout.trim() === '42', `stdout=${JSON.stringify(afterAbort.stdout)} ready=${pool.stats().ready}`)

    const pingOut2 = join(mainWs, 'ping-timeout.out')
    const timeoutPidFile = join(mainWs, 'timeout-child.pid')
    const timeoutPidPromise = (async (): Promise<number> => {
      await waitFor('timeout child pid file', () => existsSync(timeoutPidFile) && readFileSync(timeoutPidFile, 'utf8').trim().length > 0, 15_000)
      return Number.parseInt(readFileSync(timeoutPidFile, 'utf8').trim(), 10)
    })()
    const timeoutChildPromise = timeoutPidPromise
    const timeoutPromise = pool.execute({
      ...concKey,
      routing: 'stateless',
      timeoutMs: 1500,
      command: `$p = Start-Process -FilePath 'C:\\Windows\\System32\\ping.exe' -ArgumentList '-n','30','127.0.0.1' -PassThru -WindowStyle Hidden -RedirectStandardOutput ${psq(pingOut2)}; Set-Content -LiteralPath 'timeout-child.pid' -Value $p.Id; $p.WaitForExit()`,
    })
    const timeoutChild = await timeoutChildPromise
    const timeoutChildAliveBefore = alive(timeoutChild)
    const timedOut = await timeoutPromise
    await waitFor('timed-out tree gone', () => !alive(timeoutChild), 8_000)
    const timeoutAttributed = claim(tracker, timedOut)
    ok('timeout terminates the REPL and its native grandchild and reports exit 1', timedOut.timedOut && !timedOut.completed && timedOut.exitCode === 1 && timeoutChildAliveBefore && !alive(timeoutChild)
      && events.some((event) => event.type === 'shell-destroyed' && event.pid === timedOut.pid && event.reason === 'timeout') && timeoutAttributed,
    `timedOut=${timedOut.timedOut} completed=${timedOut.completed} childPid=${timeoutChild} aliveBefore=${timeoutChildAliveBefore} aliveAfter=${alive(timeoutChild)} elapsed=${timedOut.elapsedMs.toFixed(0)}ms attributed=${timeoutAttributed}`)
    await waitReady(tracker, 1)
    const afterTimeout = await run(tracker, { ...concKey, command: '40+2', routing: 'stateless', timeoutMs: 20_000 })
    ok('pool serves a new READY shell after timeout', afterTimeout.completed && afterTimeout.exitCode === 0 && afterTimeout.stdout.trim() === '42', `stdout=${JSON.stringify(afterTimeout.stdout)}`)

    ok('attribution hook log is empty after all identity-checked runs', tracker.commands.length === 0, `unmatchedHookRecords=${tracker.commands.length}`)
  } finally {
    await pool.dispose()
  }

  // ---- async attribution hook ordering ------------------------------------
  const wsH = join(RUN_ROOT, 'hook-ws')
  mkdirSync(wsH, { recursive: true })
  const delayed: CommandRecord[] = []
  const hookPool = new ShellPool({
    tempRoot: join(RUN_ROOT, 'hook-temp'),
    buffer: 0, maxSessions: 1, maxPoolShells: 4, idleRecycleMs: 120_000, sweepIntervalMs: 80,
    onCommand: async (record) => { await sleep(80); delayed.push(record) },
  })
  const KH: PoolKey = { sessionId: 'hook', workspaceRoot: wsH, mode: 'workspace-write' }
  try {
    await hookPool.activate(KH)
    await waitFor('hook pool ready', () => hookPool.stats().ready === 1)
    const pending = hookPool.execute({ ...KH, command: '40+2', routing: 'stateless' })
    await sleep(20)
    const during = delayed.length
    const outcomeH = await pending
    ok('onCommand hook is awaited before execute resolves (attribution logged before visible)', during === 0 && delayed.length === 1 && delayed[0] === outcomeH,
      `recordsAfter20ms=${during} recordsAtResolve=${delayed.length} identity=${delayed[0] === outcomeH}`)
  } finally {
    await hookPool.dispose()
  }
}

// ---------------------------------------------------------------------------
// 3. Subshell isolation, purity, latency
// ---------------------------------------------------------------------------
async function subshellTests(): Promise<void> {
  section('10. subshell isolation (strong option): purity, streams, multi-line, exit codes, deny')
  const ws = join(RUN_ROOT, 'sub-ws')
  mkdirSync(ws, { recursive: true })
  const tracker = makePool('sub', { isolation: 'subshell', buffer: 0, maxSessions: 1, maxPoolShells: 4, idleRecycleMs: 120_000 })
  const key: PoolKey = { sessionId: 'sub', workspaceRoot: ws, mode: 'workspace-write' }
  try {
    await tracker.pool.activate(key)
    await waitReady(tracker, 1)
    let r = await run(tracker, { ...key, command: "Set-Location C:\\; $env:DSH_SUB_LEAK = 'x'; $leakvar = 7; 'child-done'", routing: 'stateless', timeoutMs: 30_000 })
    ok('subshell command runs in a one-shot child', r.completed && r.exitCode === 0 && r.stdout.trim() === 'child-done' && r.sandbox.denied === false, `exit=${r.exitCode} stdout=${JSON.stringify(r.stdout)}`)
    r = await run(tracker, { ...key, command: "'cwd=' + (Get-Location).ProviderPath + '|env=' + [bool](Test-Path Env:\\DSH_SUB_LEAK) + '|var=' + [bool](Test-Path variable:leakvar)", routing: 'stateless', timeoutMs: 30_000 })
    ok('subshell mode leaks no cwd/env/variable into the REPL', r.completed && r.exitCode === 0 && r.stdout.trim() === `cwd=${ws}|env=False|var=False`, `stdout=${JSON.stringify(r.stdout)}`)
    r = await run(tracker, { ...key, command: "$a = 1\n$b = 2\r\nif ($a + $b -eq 3) { 'sub-multi-ok' }", routing: 'stateless', timeoutMs: 30_000 })
    ok('subshell mode handles multi-line commands', r.completed && r.exitCode === 0 && r.stdout.trim() === 'sub-multi-ok', `exit=${r.exitCode} stdout=${JSON.stringify(r.stdout)}`)
    r = await run(tracker, { ...key, command: "Write-Error 'sub-soft'", routing: 'stateless', timeoutMs: 30_000 })
    ok('subshell non-terminating error -> exit 1 with plain-text stderr (no CLIXML)', r.completed && r.exitCode === 1 && r.stderr.includes('sub-soft') && !r.stderr.includes('CLIXML'), `exit=${r.exitCode} stderr=${JSON.stringify(r.stderr.slice(0, 100))}`)
    r = await run(tracker, { ...key, command: 'cmd /c exit 7', routing: 'stateless', timeoutMs: 30_000 })
    ok('subshell native exit code preserved', r.completed && r.exitCode === 7, `exit=${r.exitCode} stderr=${JSON.stringify(r.stderr.slice(0, 80))}`)
    r = await run(tracker, { ...key, command: "[Console]::Out.WriteLine('o'); [Console]::Error.WriteLine('e'); cmd /c exit 3", routing: 'stateless', timeoutMs: 30_000 })
    ok('subshell keeps stdout and stderr separate and keeps LASTEXITCODE', r.completed && r.exitCode === 3 && r.stdout.trim() === 'o' && r.stderr.trim() === 'e', `exit=${r.exitCode} stdout=${JSON.stringify(r.stdout)} stderr=${JSON.stringify(r.stderr)}`)
    r = await run(tracker, { ...key, command: "'read=' + [Console]::In.ReadToEnd().Length", routing: 'stateless', timeoutMs: 30_000 })
    ok('subshell child stdin is a closed private pipe (EOF)', r.completed && r.exitCode === 0 && r.stdout.trim() === 'read=0', `stdout=${JSON.stringify(r.stdout)} elapsed=${r.elapsedMs.toFixed(0)}ms`)
    r = await run(tracker, { ...key, command: "Set-Content -LiteralPath 'sub-ok.txt' -Value 'y'; Get-Content -LiteralPath 'sub-ok.txt'", routing: 'stateless', timeoutMs: 30_000 })
    ok('subshell child inherits the workspace grant', r.completed && r.exitCode === 0 && r.stdout.trim() === 'y' && existsSync(join(ws, 'sub-ok.txt')), `exit=${r.exitCode} stdout=${JSON.stringify(r.stdout)}`)
    const outside = join(RUN_ROOT, `sub-deny-${RUN_ID}.txt`)
    r = await run(tracker, { ...key, command: `[IO.File]::WriteAllText(${psq(outside)}, 'x')`, routing: 'stateless', timeoutMs: 30_000 })
    ok('subshell child is denied outside the workspace and classified', r.completed && r.exitCode !== 0 && r.sandbox.denied === true && !existsSync(outside), `exit=${r.exitCode} denied=${r.sandbox.denied} fileExists=${existsSync(outside)}`)
    metric('subshell 40+2 latency', `${(await run(tracker, { ...key, command: '40+2', routing: 'stateless', timeoutMs: 30_000 })).elapsedMs.toFixed(1)} ms (includes one-shot child startup)`)
  } finally {
    await tracker.pool.dispose()
  }
}

// ---------------------------------------------------------------------------
// 4. Fail-closed confinement setup
// ---------------------------------------------------------------------------
async function failClosedTests(): Promise<void> {
  section('11. fail-closed: setup failures reject before any command runs')
  const ws = join(RUN_ROOT, 'fc-ws')
  mkdirSync(ws, { recursive: true })
  const tracker = makePool('fc', { buffer: 0, maxSessions: 2, maxPoolShells: 6, idleRecycleMs: 120_000 })
  const { pool, events } = tracker
  try {
    const missing = join(RUN_ROOT, 'fc-missing-ws')
    let missingError = ''
    try {
      await pool.execute({ sessionId: 'fc1', workspaceRoot: missing, mode: 'workspace-write', command: '40+2', routing: 'stateless' })
    } catch (error) { missingError = msg(error) }
    const fcTemp = tracker.options.tempRoot as string
    const missingTempEntries = existsSync(fcTemp) ? readdirSync(fcTemp) : []
    ok('non-existent workspace rejects, nothing runs, no temp left', missingError.includes('does not exist') && !existsSync(missing) && missingTempEntries.length === 0
      && events.filter((event) => event.type === 'shell-creating' || event.type === 'shell-ready').length === 0 && pool.stats().activeSessions === 0,
    `threw=${missingError.slice(0, 140)} tempEntries=${missingTempEntries.length} shellEvents=${events.filter((event) => event.type === 'shell-creating').length}`)

    const ws2 = join(RUN_ROOT, 'fc-ws-inside')
    mkdirSync(ws2, { recursive: true })
    const tempInside = join(ws2, '.private-temp')
    const tracker2 = makePool('fc2', { buffer: 0, maxSessions: 1, maxPoolShells: 4, tempRoot: tempInside, idleRecycleMs: 120_000 })
    const acl = await import(pathToFileURL(join(DSH_ROOT, 'packages/sandbox/sandbox-windows-acl/src/index.ts')).href)
    const wsSid = acl.workspaceWriteSid(ws2) as string
    let insideError = ''
    try {
      await tracker2.pool.execute({ sessionId: 'fc2', workspaceRoot: ws2, mode: 'workspace-write', command: '40+2', routing: 'stateless' })
    } catch (error) { insideError = msg(error) }
    const insideEntries = existsSync(tempInside) ? readdirSync(tempInside) : []
    const icacls = execFileSync('icacls', [ws2], { encoding: 'utf8', windowsHide: true })
    ok('temp root inside workspace rejects before any grant or spawn; temp dir is cleaned', insideError.length > 0 && insideError !== 'nothing' && !icacls.includes(wsSid)
      && insideEntries.length === 0 && tracker2.events.filter((event) => event.type === 'shell-creating').length === 0 && tracker2.pool.stats().activeSessions === 0,
    `threw=${insideError.slice(0, 160)} wsAcePresent=${icacls.includes(wsSid)} tempEntries=${insideEntries.length} shellEvents=${tracker2.events.filter((event) => event.type === 'shell-creating').length}`)
    await tracker2.pool.dispose()

    // The first pool is still usable after two failed setups.
    const goodKey: PoolKey = { sessionId: 'fc-good', workspaceRoot: ws, mode: 'workspace-write' }
    await pool.activate(goodKey)
    await waitReady(tracker, 1)
    const good = await run(tracker, { ...goodKey, command: '40+2', routing: 'stateless', timeoutMs: 20_000 })
    ok('pool remains usable after rejected setups and runs only in a valid workspace', good.completed && good.exitCode === 0 && good.stdout.trim() === '42', `stdout=${JSON.stringify(good.stdout)}`)
  } finally {
    await pool.dispose()
  }
}

// ---------------------------------------------------------------------------
// 4b. v2 state machine: spare/bound reuse, fresh, reset/stateful, dirty,
//     has-children, hung timeout, idle retention, bound cap, session disposal
// ---------------------------------------------------------------------------
async function stateMachineTests(): Promise<void> {
  section('13. v2 state machine: bound reuse, fresh, dirty, has-children, timeout, idle retention, caps')
  const ws = join(RUN_ROOT, 'sm-ws')
  mkdirSync(ws, { recursive: true })
  const t = makePool('sm', { spareTarget: 2, maxBoundPerSession: 1, idleRetentionMs: 60_000, idleRecycleMs: 120_000, sweepIntervalMs: 40, maxSessions: 2, maxPoolShells: 12 })
  const { pool, events } = t
  const K: PoolKey = { sessionId: 'sm', workspaceRoot: ws, mode: 'workspace-write' }
  try {
    await pool.activate(K)
    let st = await waitReady(t, 1)
    ok('activate warms targetReady=spareTarget unbound spares (2) and no bound terminal yet', st.targetReady === 2 && st.spare === 2 && st.ready === 2 && st.bound === 0 && st.stateful === 0,
      JSON.stringify({ targetReady: st.targetReady, spare: st.spare, ready: st.ready, bound: st.bound }))
    const r1 = await run(t, { ...K, command: '40+2', routing: 'stateless', timeoutMs: 20_000 })
    const p1 = r1.pid as number
    await waitReady(t, 1)
    st = pool.stats()
    ok('claiming a spare makes it the bound terminal and immediately refills the spare target', r1.completed && r1.exitCode === 0 && r1.stdout.trim() === '42' && r1.fresh === false
      && st.spare === 2 && st.bound === 1 && st.ready === st.targetReady && sessionOf(st, K)?.boundPids.includes(p1) === true,
    `stdout=${JSON.stringify(r1.stdout)} spare=${st.spare} bound=${st.bound} boundPids=[${sessionOf(st, K)?.boundPids.join(',')}]`)

    // Ordinary command mutations (cwd/env/variables/functions/aliases) are
    // reset/isolated, and the same bound pid is reused.
    const mut = await run(t, { ...K, command: "Set-Location $env:TEMP; $env:SM_LEAK = '1'; $lv = 5; function smfn { 'x' }; Set-Alias smal Get-ChildItem; 'mutated'", routing: 'stateless', timeoutMs: 20_000 })
    const clean = await run(t, { ...K, command: "'env=' + [bool](Test-Path Env:\\SM_LEAK) + '|var=' + [bool](Get-Variable lv -ErrorAction Ignore) + '|fn=' + [bool](Get-Command smfn -ErrorAction Ignore) + '|al=' + [bool](Get-Command smal -ErrorAction Ignore) + '|cwd=' + ((Get-Location).ProviderPath -eq " + psq(ws) + ")", routing: 'stateless', timeoutMs: 20_000 })
    ok('ordinary command reuses the bound pid and leaves cwd/env/variables/functions/aliases clean', mut.completed && clean.completed && clean.exitCode === 0
      && mut.pid === p1 && clean.pid === p1 && clean.stdout.trim() === 'env=False|var=False|fn=False|al=False|cwd=True' && clean.dirty === false,
    `mutPid=${mut.pid} cleanPid=${clean.pid} cleanStdout=${JSON.stringify(clean.stdout)} dirty=${String(clean.dirty)}`)

    // fresh: forces a newly claimed spare; the idle bound terminal is retired.
    const fresh1 = await run(t, { ...K, command: "'fresh-pid=' + $PID", routing: 'stateless', fresh: true, timeoutMs: 20_000 })
    const p2 = fresh1.pid as number
    ok('fresh:true claims a new spare, reports fresh, retires the previous idle bound terminal (fresh-replaced)', fresh1.completed && fresh1.fresh === true && fresh1.fresh !== undefined
      && fresh1.stdout.trim() === `fresh-pid=${p2}` && p2 !== p1 && !alive(p1)
      && events.some((event) => event.type === 'shell-destroyed' && event.pid === p1 && event.reason === 'fresh-replaced'),
    `p1=${p1} p2=${p2} oldAlive=${alive(p1)} fresh=${String(fresh1.fresh)}`)
    await waitReady(t, 1)
    const freshState = await run(t, { ...K, command: "$fs = 1; $env:SM_FS = 'yes'; 'fs-set'", routing: 'stateless', stateful: true, fresh: true, timeoutMs: 20_000 })
    const p3 = freshState.pid as number
    const stateCheck = await run(t, { ...K, command: "'fs=' + $fs + '|env=' + $env:SM_FS + '|pid=' + $PID", routing: 'stateful', timeoutMs: 20_000 })
    ok('fresh+stateful claims a new spare; state persists for the next stateful command on that pid', freshState.completed && freshState.fresh === true && freshState.routing === 'stateful'
      && p3 !== p2 && !alive(p2) && events.some((event) => event.type === 'shell-destroyed' && event.pid === p2 && event.reason === 'fresh-replaced')
      && stateCheck.completed && stateCheck.pid === p3 && stateCheck.stateReset === false && stateCheck.stdout.trim() === `fs=1|env=yes|pid=${p3}`,
    `p2=${p2} p3=${p3} stateCheck=${JSON.stringify(stateCheck.stdout)} stateReset=${String(stateCheck.stateReset)}`)
    // An ordinary command after stateful retires that terminal and runs clean.
    const ord = await run(t, { ...K, command: "'fsvar=' + [bool](Get-Variable fs -ErrorAction Ignore) + '|cwd=' + ((Get-Location).ProviderPath -eq " + psq(ws) + ")", routing: 'stateless', timeoutMs: 20_000 })
    const p4 = ord.pid as number
    ok('ordinary command after stateful uses a fresh spare (old stateful bound pid retired as stateful-state)', ord.completed && ord.exitCode === 0 && p4 !== p3 && !alive(p3)
      && ord.stdout.trim() === 'fsvar=False|cwd=True' && events.some((event) => event.type === 'shell-destroyed' && event.pid === p3 && event.reason === 'stateful-state'),
    `ordPid=${p4} oldStatefulPid=${p3} oldAlive=${alive(p3)} stdout=${JSON.stringify(ord.stdout)}`)
    await waitReady(t, 1)

    // dirty: an ordinary command whose reset is defeated leaves cwd/env
    // changed; the REPL reports it in the sentinel, the pool marks the
    // terminal dirty and never reuses it (destroyed as "dirty", next claims spare).
    const dirty = await run(t, { ...K, command: "function global:__DSH_Reset { }; Set-Location C:\\Windows; $env:SM_DIRTY = 'x'; 'dirtied'", routing: 'stateless', timeoutMs: 20_000 })
    const afterDirty = await run(t, { ...K, command: "'dirtyEnv=' + [bool](Test-Path Env:\\SM_DIRTY) + '|cwd=' + ((Get-Location).ProviderPath -eq " + psq(ws) + ")", routing: 'stateless', timeoutMs: 20_000 })
    const p5 = afterDirty.pid as number
    ok('dirty: changed cwd/env after an ordinary command is detected via the sentinel, terminal destroyed as dirty and replaced by a spare', dirty.completed && dirty.dirty === true && dirty.pid === p4 && p5 !== p4 && !alive(p4)
      && events.some((event) => event.type === 'shell-destroyed' && event.pid === p4 && event.reason === 'dirty')
      && afterDirty.completed && afterDirty.stdout.trim() === 'dirtyEnv=False|cwd=True',
    `dirtyPid=${dirty.pid} dirty=${String(dirty.dirty)} nextPid=${p5} oldAlive=${alive(p4)} nextStdout=${JSON.stringify(afterDirty.stdout)}`)
    await waitReady(t, 1)

    // has-children: the foreground sentinel arrives while the Job still has a
    // descendant holding stdout open and writing after the parent returned.
    // The pool must keep collecting until the child exits, then keep the
    // terminal bound and reusable.
    const childCmd = "cmd /c 'start /b cmd /c \"ping -n 2 127.0.0.1 >nul & echo child-late & echo child-err 1>&2\"'; 'parent-done'"
    const child = await run(t, { ...K, command: childCmd, routing: 'stateless', timeoutMs: 15_000 })
    ok('has-children: output-stream relay waits for the descendant that inherited stdout/stderr and returns complete output', child.completed && child.exitCode === 0
      && child.pid === p5 && child.stdout.includes('parent-done') && child.stdout.includes('child-late') && child.stderr.includes('child-err') && child.elapsedMs >= 500,
    `hasChildren=${String(child.hasChildren)} exit=${String(child.exitCode)} elapsed=${child.elapsedMs.toFixed(0)}ms stdout=${JSON.stringify(child.stdout)} stderr=${JSON.stringify(child.stderr)}`)
    const afterChild = await run(t, { ...K, command: '40+2', routing: 'stateless', timeoutMs: 20_000 })
    ok('has-children: bound terminal stays alive and is reused after the child exits', afterChild.completed && afterChild.pid === p5 && afterChild.stdout.trim() === '42' && alive(p5) && afterChild.hasChildren === false,
      `pid=${afterChild.pid} sameAsParent=${afterChild.pid === p5} alive=${alive(p5)} stdout=${JSON.stringify(afterChild.stdout)}`)

    // hung with children: a descendant outlives the deadline -> timedOut,
    // whole Job tree killed (destroyed event carries jobEmptyMs), next command
    // gets a spare with a different pid.
    const hung = await run(t, { ...K, command: "cmd /c 'start /b cmd /c \"ping -n 30 127.0.0.1 >nul\"'; 'parent-done'", routing: 'stateless', timeoutMs: 1_500 })
    const hungDestroyed = events.find((event) => event.type === 'shell-destroyed' && event.pid === p5 && event.reason === 'timeout')
    const afterHung = await run(t, { ...K, command: '40+2', routing: 'stateless', timeoutMs: 20_000 })
    ok('hung: a descendant outliving the deadline times out, the whole tree is killed (jobEmptyMs observed) and the next command uses a spare', hung.timedOut === true && hung.completed === false && hung.pid === p5
      && hungDestroyed !== undefined && hungDestroyed.jobEmptyMs !== undefined && !alive(p5) && afterHung.completed && afterHung.pid !== p5 && afterHung.stdout.trim() === '42',
    `timedOut=${String(hung.timedOut)} elapsed=${hung.elapsedMs.toFixed(0)}ms destroyed=${hungDestroyed !== undefined} jobEmptyMs=${String(hungDestroyed?.jobEmptyMs)} nextPid=${afterHung.pid} oldPid=${p5}`)
    // A hidden Start-Process child (ShellExecute path) does not inherit the
    // per-command output pipes. The sentinel is therefore emitted as soon as
    // the parent command returns: the pool must not wait for the Job to empty
    // (official outputStreamsClosed semantics). The hidden child may still be
    // running (hasChildren is a diagnostic flag), and the bound REPL stays usable.
    const hiddenPid = afterHung.pid as number
    const hidden = await run(t, { ...K, command: "Start-Process -FilePath cmd.exe -ArgumentList '/c','ping -n 2 127.0.0.1 >nul' -WindowStyle Hidden; 'parent-done'", routing: 'stateless', timeoutMs: 1_200 })
    const afterHidden = await run(t, { ...K, command: '40+2', routing: 'stateless', timeoutMs: 20_000 })
    ok('has-children is output-stream driven: a hidden Start-Process child that does not hold stdout/stderr does not block or time out the command; the bound pid is reused', hidden.completed === true && hidden.timedOut === false && hidden.exitCode === 0
      && hidden.stdout.trim() === 'parent-done' && hidden.pid === hiddenPid && hidden.elapsedMs < 800 && hidden.hasChildren === true
      && afterHidden.completed && afterHidden.pid === hiddenPid && afterHidden.stdout.trim() === '42',
    `completed=${String(hidden.completed)} timedOut=${String(hidden.timedOut)} exit=${String(hidden.exitCode)} elapsed=${hidden.elapsedMs.toFixed(0)}ms hasChildren=${String(hidden.hasChildren)} stdout=${JSON.stringify(hidden.stdout)} nextPid=${afterHidden.pid}`)
    await waitReady(t, 1)
  } finally {
    await pool.dispose()
  }

  // ---- idle retention: bound terminal idle > idleRetentionMs is reclaimed;
  //      spares and the session remain; a busy terminal is not reclaimed.
  const wsI = join(RUN_ROOT, 'sm-idle-ws')
  mkdirSync(wsI, { recursive: true })
  const ti = makePool('sm-idle', { buffer: 0, spareTarget: 1, maxBoundPerSession: 1, idleRetentionMs: 250, idleRecycleMs: 120_000, sweepIntervalMs: 40, maxSessions: 1, maxPoolShells: 4 })
  const KI: PoolKey = { sessionId: 'sm-idle', workspaceRoot: wsI, mode: 'workspace-write' }
  try {
    await ti.pool.activate(KI)
    await waitReady(ti, 1)
    const first = await run(ti, { ...KI, command: '40+2', routing: 'stateless', timeoutMs: 20_000 })
    const b1 = first.pid as number
    ok('idle retention: first command binds a terminal', first.completed && ti.pool.stats().bound === 1 && sessionOf(ti.pool.stats(), KI)?.boundPids.includes(b1) === true, `boundPid=${b1}`)
    // The refill spare is created asynchronously when the first command claims
    // the initial spare; its pwsh startup can outlive the short 250ms idle
    // retention window. Reclaim of the bound terminal only needs bound==0 and
    // the idle-retention event; wait for the in-flight refill to finish before
    // asserting that a spare is ready (spareCreating/spares are distinct).
    await waitFor('idle retention reclaim + spare refill', () => {
      const session = sessionOf(ti.pool.stats(), KI)
      return session?.bound === 0 && session.creating === 0 && session.spare === 1
        && ti.events.some((event) => event.type === 'shell-destroyed' && event.pid === b1 && event.reason === 'idle-retention')
    }, 15_000)
    const idleStats = ti.pool.stats()
    ok('idle retention: idle bound terminal killed (idle-retention), spare and session stay active', !alive(b1)
      && ti.events.some((event) => event.type === 'shell-destroyed' && event.pid === b1 && event.reason === 'idle-retention')
      && idleStats.activeSessions === 1 && idleStats.bound === 0 && idleStats.spare === 1 && idleStats.ready === 1,
    `b1=${b1} alive=${alive(b1)} active=${idleStats.activeSessions} bound=${idleStats.bound} spare=${idleStats.spare}`)
    const second = await run(ti, { ...KI, command: '40+2', routing: 'stateless', timeoutMs: 20_000 })
    const b2 = second.pid as number
    ok('idle retention: next command claims a fresh spare after the bound terminal was reclaimed', second.completed && b2 !== b1 && second.stdout.trim() === '42' && ti.pool.stats().bound === 1,
      `b1=${b1} b2=${b2} stdout=${JSON.stringify(second.stdout)}`)
    const busy = ti.pool.execute({ ...KI, command: "Start-Sleep -Milliseconds 700; 'busy-ok'", routing: 'stateless', timeoutMs: 10_000 })
    await sleep(400)
    const mid = ti.pool.stats()
    const midSession = sessionOf(mid, KI)
    const busyResult = await busy
    ok('idle retention: a busy terminal is not reclaimed past idleRetentionMs and completes', mid.bound === 1 && mid.leased === 1 && midSession?.boundStates.includes('busy') === true
      && busyResult.completed && busyResult.pid === b2 && busyResult.stdout.trim() === 'busy-ok',
    `mid.bound=${mid.bound} mid.leased=${mid.leased} boundStates=${midSession?.boundStates.join(',')} completed=${busyResult.completed} elapsed=${busyResult.elapsedMs.toFixed(0)}ms`)
    await waitFor('second idle retention reclaim', () => sessionOf(ti.pool.stats(), KI)?.bound === 0
      && ti.events.some((event) => event.type === 'shell-destroyed' && event.pid === b2 && event.reason === 'idle-retention'), 8_000)
    ok('idle retention applies again after the busy command settles', !alive(b2) && ti.events.some((event) => event.type === 'shell-destroyed' && event.pid === b2 && event.reason === 'idle-retention'), `b2=${b2} alive=${alive(b2)}`)
  } finally {
    await ti.pool.dispose()
  }

  // ---- maxBoundPerSession=2: two concurrent commands get two bound
  //      terminals; a third waits and reuses an idle one.
  const wsB = join(RUN_ROOT, 'sm-cap-ws')
  mkdirSync(wsB, { recursive: true })
  const tb = makePool('sm-cap', { spareTarget: 1, maxBoundPerSession: 2, idleRetentionMs: 60_000, idleRecycleMs: 120_000, sweepIntervalMs: 40, maxSessions: 1, maxPoolShells: 6 })
  const KB: PoolKey = { sessionId: 'sm-cap', workspaceRoot: wsB, mode: 'workspace-write' }
  try {
    await tb.pool.activate(KB)
    await waitReady(tb, 1)
    // A second bound terminal needs the refill spare, whose pwsh startup takes
    // hundreds of ms under real confinement. Hold the first bound terminal
    // busy long enough for that refill to finish; then the second command
    // claims it concurrently while the third waits and reuses an idle bound.
    const firstPromise = tb.pool.execute({ ...KB, command: "Start-Sleep -Milliseconds 3500; 'm1'", routing: 'stateless', timeoutMs: 20_000 })
    await waitFor('first maxBound command holds its bound terminal', () => {
      const stats = tb.pool.stats()
      return stats.bound === 1 && stats.leased === 1 && sessionOf(stats, KB)?.leasedPids.length === 1
    }, 15_000)
    const [second, third] = await Promise.all([
      tb.pool.execute({ ...KB, command: "Start-Sleep -Milliseconds 250; 'm2'", routing: 'stateless', timeoutMs: 20_000 }),
      tb.pool.execute({ ...KB, command: "'m3'", routing: 'stateless', timeoutMs: 20_000 }),
    ])
    const first = await firstPromise
    const triple = [first, second, third]
    await waitReady(tb, 1)
    const pids = new Set(triple.map((outcome) => outcome.pid))
    const capStats = tb.pool.stats()
    ok('maxBoundPerSession=2: three concurrent commands complete on two bound pids; third waits and reuses an idle bound terminal', triple.every((outcome) => outcome.completed && outcome.exitCode === 0)
      && triple[0].stdout.trim() === 'm1' && triple[1].stdout.trim() === 'm2' && triple[2].stdout.trim() === 'm3' && pids.size === 2 && triple[0].pid !== triple[1].pid && capStats.bound === 2 && capStats.spare === 1,
    `pids=[${triple.map((outcome) => outcome.pid).join(',')}] distinct=${pids.size} bound=${capStats.bound} spare=${capStats.spare} elapsed=[${triple.map((outcome) => outcome.elapsedMs.toFixed(0)).join(',')}]`)
    const pidsBeforeDispose = [...(sessionOf(tb.pool.stats(), KB)?.sparePids ?? []), ...(sessionOf(tb.pool.stats(), KB)?.boundPids ?? [])]
    await tb.pool.deactivateSession(KB.sessionId, 'test-dispose')
    ok('deactivateSession kills every bound and spare terminal of that session tree', pidsBeforeDispose.length === 3 && pidsBeforeDispose.every((pid) => !alive(pid))
      && tb.pool.stats().activeSessions === 0 && tb.pool.stats().bound === 0 && tb.pool.stats().spare === 0,
    `pids=[${pidsBeforeDispose.join(',')}] allDead=${pidsBeforeDispose.every((pid) => !alive(pid))} active=${tb.pool.stats().activeSessions}`)
  } finally {
    await tb.pool.dispose()
  }
}

// ---------------------------------------------------------------------------
// 5. Latency benchmark
// ---------------------------------------------------------------------------
async function latencyTests(): Promise<void> {
  section('12. latency: warm READY lease vs refill-bound steady state')
  const ws = join(RUN_ROOT, 'lat-ws')
  mkdirSync(ws, { recursive: true })
  const tracker = makePool('lat', { buffer: 1, maxSessions: 1, maxPoolShells: 8, idleRecycleMs: 120_000, sweepIntervalMs: 1000 })
  const { pool, events } = tracker
  const key: PoolKey = { sessionId: 'lat', workspaceRoot: ws, mode: 'workspace-write' }
  try {
    const activateAt = performance.now()
    await pool.activate(key)
    await waitReady(tracker, 1)
    const firstReadyMs = performance.now() - activateAt
    const startups = events.filter((event) => event.type === 'shell-ready').map((event) => event.startupMs ?? 0)
    metric('startup', `first ready ${firstReadyMs.toFixed(0)} ms after activate; shell-ready startupMs samples=[${fmt(startups)}] median=${median(startups).toFixed(0)} ms`)

    const gitOut = execFileSync('git', ['-C', DSH_ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim()
    const cases: Array<{ name: string; command: string; check: (outcome: CommandRecord) => string }> = [
      { name: 'noop', command: '', check: (o) => (o.exitCode === 0 ? '' : 'exit') },
      { name: '40+2', command: '40+2', check: (o) => (o.stdout.trim() === '42' ? '' : 'stdout') },
      { name: 'Get-ChildItem', command: 'Get-ChildItem', check: (o) => (o.exitCode === 0 ? '' : 'exit') },
      { name: 'git rev-parse HEAD', command: `git -C ${psq(DSH_ROOT)} rev-parse HEAD`, check: (o) => (o.stdout.trim() === gitOut ? '' : 'hash') },
      { name: 'Start-Sleep 200ms', command: 'Start-Sleep -Milliseconds 200', check: (o) => (o.exitCode === 0 ? '' : 'exit') },
    ]
    for (const testCase of cases) {
      const samples: number[] = []
      let last = ''
      for (let i = 0; i < 5; i += 1) {
        await waitReady(tracker, 1)
        const outcome = await run(tracker, { ...key, command: testCase.command, routing: 'stateless', timeoutMs: 30_000 })
        samples.push(outcome.elapsedMs)
        last = testCase.check(outcome) || (outcome.stdout.replace(/\r?\n/g, ' | ').slice(0, 48))
        if (testCase.check(outcome) !== '' || !outcome.completed) ok(`latency sample ${testCase.name}`, false, `exit=${outcome.exitCode} stdout=${JSON.stringify(outcome.stdout)}`)
      }
      metric(`LAT warm-lease ${testCase.name}`, `samples=[${fmt(samples)}] ms median=${median(samples).toFixed(2)} ms min=${Math.min(...samples).toFixed(2)} ms | out="${last}"`)
    }

    // Refill start relative to lease.
    const delays: number[] = []
    for (let i = 0; i < events.length; i += 1) {
      const event = events[i] as PoolEvent
      if (event.type !== 'shell-leased') continue
      for (let j = i - 1; j >= 0; j -= 1) {
        const earlier = events[j] as PoolEvent
        if (earlier.type === 'shell-creating' && earlier.key?.sessionId === event.key?.sessionId) {
          delays.push((event.at ?? 0) - (earlier.at ?? 0))
          break
        }
      }
    }
    metric('refill started at lease', `preceding shell-creating event offsets=[${delays.join(',')}] ms (before the shell-leased event); creating count at lease events=[${events.filter((e) => e.type === 'shell-leased').map((e) => e.creating).join(',')}]`)

    // Back-to-back sequential commands with no waiting for refill.
    await waitReady(tracker, 1)
    const burst: number[] = []
    const burstT0 = performance.now()
    let burstOk = true
    for (let i = 0; i < 8; i += 1) {
      const outcome = await run(tracker, { ...key, command: '40+2', routing: 'stateless', timeoutMs: 30_000 })
      burst.push(outcome.elapsedMs)
      if (outcome.stdout.trim() !== '42' || outcome.exitCode !== 0) burstOk = false
    }
    metric('BACK-TO-BACK buffer=1 8x 40+2', `per-command=[${fmt(burst)}] ms; sum=${(performance.now() - burstT0).toFixed(0)} ms; warm-expectation violated after ready drained -> waits for refill (see samples); allCorrect=${burstOk}`)
  } finally {
    await pool.dispose()
  }

  // Larger buffer absorbs a burst, but steady-state above startup throughput still waits.
  const t4 = makePool('lat4', { buffer: 4, maxSessions: 1, maxPoolShells: 10, idleRecycleMs: 120_000, sweepIntervalMs: 1000 })
  try {
    await t4.pool.activate(key)
    await waitReady(t4, 1)
    const burst4: number[] = []
    for (let i = 0; i < 8; i += 1) {
      const outcome = await t4.pool.execute({ ...key, command: '40+2', routing: 'stateless', timeoutMs: 30_000 })
      burst4.push(outcome.elapsedMs)
    }
    metric('BACK-TO-BACK buffer=4 8x 40+2', `per-command=[${fmt(burst4)}] ms; immediate(<200ms)=${burst4.filter((v) => v < 200).length}/8; remaining wait for refill`)
  } finally {
    await t4.pool.dispose()
  }
}

// ---------------------------------------------------------------------------
// Run everything, clean up
// ---------------------------------------------------------------------------
let exitCode = 0
try {
  record(`RUN ${RUN_ID} | cwd=${process.cwd()} | node=${process.version} | dshRoot=${DSH_ROOT}`)
  await staticTests()
  await readinessTests()
  await mainTests()
  await subshellTests()
  await failClosedTests()
  await stateMachineTests()
  await latencyTests()
} catch (error) {
  record(`FATAL | ${error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error)}`)
  exitCode = 2
} finally {
  delete process.env.DSH_POOL_SENTINEL
  // Wait for killed processes to disappear, then verify no test path remains.
  await sleep(400)
  let leftoverTemp = ''
  try { leftoverTemp = existsSync(RUN_ROOT) ? readdirSync(RUN_ROOT).join(',') : '' } catch { leftoverTemp = 'unreadable' }
  record(`CLEANUP | lingering temp root entries before rm: [${leftoverTemp}]`)
  try { rmSync(RUN_ROOT, { recursive: true, force: true }) } catch (error) { record(`CLEANUP-FAIL | ${msg(error)}`) }
  record(`CLEANUP | run root removed: ${!existsSync(RUN_ROOT)}`)
  // A small artifact self-check: test targets outside the run root must not exist.
  for (const name of [`C:\\Windows\\Temp\\dsh_pool_deny_${RUN_ID}.txt`, `C:\\Users\\Night\\dsh_pool_deny_${RUN_ID}.txt`, `C:\\dsh_pool_deny_dir_${RUN_ID}`, join(tmpdir(), `dsh_pool_ambient_${RUN_ID}.txt`)]) {
    if (existsSync(name)) {
      record(`LEAK | unexpected test target exists: ${name}, cleaning best-effort`)
      try { rmSync(name, { recursive: true, force: true }) } catch { /* report only */ }
    }
  }
  // Repository source must be untouched.
  try {
    const porcelain = execFileSync('git', ['-C', DSH_ROOT, 'status', '--porcelain'], { encoding: 'utf8', windowsHide: true }).trim()
    record(`REPO | deepseek-harness git status --porcelain lines=${porcelain.length === 0 ? 0 : porcelain.split(/\r?\n/).length}${porcelain.length === 0 ? '' : ` | ${porcelain.split(/\r?\n/).slice(0, 5).join(' ; ')}`}`)
  } catch (error) {
    record(`REPO | git status failed: ${msg(error)}`)
  }
  // Leftover bundle scratch directories (should only be the run root we just removed).
  try {
    const scratch = readdirSync(HERE).filter((name) => name.startsWith('.tmp-'))
    record(`CLEANUP | bundle .tmp-* entries after run: [${scratch.join(',')}]`)
  } catch (error) {
    record(`CLEANUP | cannot list bundle dir: ${msg(error)}`)
  }
  const failed = results.filter((line) => line.startsWith('FAIL'))
  record(`--- END: ${results.filter((line) => line.startsWith('PASS')).length} PASS, ${failed.length} FAIL, ${results.filter((line) => line.startsWith('METRIC')).length} METRIC ---`)
  if (failed.length > 0 && exitCode === 0) exitCode = 1
}
process.exitCode = exitCode
