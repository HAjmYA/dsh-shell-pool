/**
 * Production core for a session-keyed pool of pre-warmed, kernel-confined
 * PowerShell REPLs.
 *
 * Security model (unchanged from the P1 prototype): every REPL runs under the
 * repository's `AclSandbox` restricted token (Low integrity + capability-SID
 * write grants) inside a kill-on-close Job object. `CreateProcessAsUserW` is
 * called with `lpEnvironment = NULL`. The only writable roots are the
 * session's workspace and a per-session private temp directory.
 *
 * Protocol: each command travels as `<nonce>\t<base64(utf8(command))>\n` on
 * stdin. The REPL answers with `\n__DSH_DONE__ <nonce> <exitCode>\n` on
 * stdout. Completion is the sentinel; there is no grace window. Every command
 * REPL is constructed with stdin rewritten to NUL (the protocol pipe is read
 * through a private TextReader with inheritance cleared), so native and
 * in-process readers cannot consume protocol lines.
 *
 * Exit-code rule (also implemented inside the REPL):
 *   1. terminating error            -> 1
 *   2. new `$Error` entries or `$?` false:
 *        nonzero `$LASTEXITCODE`    -> that code
 *        otherwise                  -> 1
 *   3. otherwise nonzero `$LASTEXITCODE` -> that code
 *   4. otherwise                    -> 0
 * `$LASTEXITCODE` is reset to `$null` before every command so cmdlet failures
 * cannot inherit a stale native code.
 *
 * Pool rule (v2): keys are (sessionId, workspaceRoot, mode). Each active key
 * keeps up to `spareTarget` (default 2) pre-warmed, unbound spares. A command
 * claims a spare as the session's bound terminal (or creates one on demand);
 * claiming starts refilling the spare target immediately. Bound terminals stay
 * alive across commands: ordinary commands run in a child scope (variables,
 * functions and aliases do not leak) and reset cwd/env before and after;
 * `stateful` commands keep cwd/env/variables for later stateful commands.
 * A bound terminal is never reused for an ordinary command after a stateful
 * command: the ordinary request retires it and claims a fresh spare. A bound
 * terminal idle longer than `idleRetentionMs` (default 60000) is reclaimed
 * with TerminateJobObject. A timed-out/aborted/crashed/dirty terminal is
 * reclaimed the same way and never reused. At most `maxBoundPerSession`
 * (default 1) bound terminals exist per key; concurrent commands beyond that
 * wait. Spare numbers are per key because each shell runs under the key's own
 * confinement token and private temp directory. The legacy `buffer` option is
 * an alias for `spareTarget = buffer + 1` when `spareTarget` is omitted.
 * `idleRecycleMs` remains as an opt-in whole-session recycle and defaults to
 * one hour so `idleRetentionMs` governs bound terminals by default.
 *
 * This file only imports Node builtins at module scope. The DSH modules
 * (sandbox-windows-acl, win32-process, pwsh-sandbox/helpers) are loaded lazily
 * by package-name subpath imports (`@deepseek-ai/<package>/src/...`) from the
 * DSH installation. `dshRoot` remains as an optional development fallback for
 * a source checkout where those subpath exports are not resolvable.
 */

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createInstalledWin32 } from './win32-compat.ts'

/**
 * Shell isolation actually used for a command. `reset` and `subshell` are the
 * configured pooled modes (workspace-write); `stateful` labels a command that
 * ran with state retained; `oneshot` is the read-only pooled mode, where every
 * command runs in a fresh pre-spawned pwsh because ConstrainedLanguage
 * forbids the REPL io and stdin isolation primitives.
 */
export type IsolationMode = 'reset' | 'subshell' | 'stateful' | 'oneshot'
type ReplIsolation = 'reset' | 'subshell' | 'stateful'
/** Pool-key sandbox mode. */
export type SandboxMode = 'read-only' | 'workspace-write'
/** Which routing lane executed a command (`stateful` when state was retained). */
export type PoolRouting = 'pool' | 'stateful'
/**
 * Caller's classification of a command. `'stateless'` runs an ordinary
 * command; `'stateful'` and `'unknown'` (the default) retain state. The
 * explicit `stateful` request flag takes precedence over `routing`.
 */
export type RequestRouting = 'stateless' | 'stateful' | 'unknown'

/** Pool/session identity. */
export interface PoolKey {
  sessionId: string
  workspaceRoot: string
  mode: SandboxMode
}

/** Sandbox facts reported for one command. */
export interface SandboxFacts {
  mode: SandboxMode
  enforcement: 'partial'
  denied: boolean
  runnerFailed: boolean
}

/** Everything attributed to the session that issued one command. */
export interface CommandRecord {
  commandId: string
  sessionId: string
  workspaceRoot: string
  mode: SandboxMode
  /** `'pool'` only when the caller explicitly marked the command stateless. */
  routing: PoolRouting
  /** Isolation used by the shell that ran the command. */
  isolation: IsolationMode
  command: string
  stdout: string
  stderr: string
  /**
   * Aggregated exit code. A timed-out command reports 1, matching the official
   * pwsh-local executor's timeout exit semantics; other incomplete outcomes
   * (abort, crash, output limit) keep `null`.
   */
  exitCode: number | null
  completed: boolean
  timedOut: boolean
  aborted: boolean
  crashed: boolean
  outputLimitExceeded: boolean
  sandbox: SandboxFacts
  /** PID of the REPL that ran the command, or null when no shell was leased. */
  pid: number | null
  /** Random identity of the REPL instance (`nonce` prefix), or null. */
  shellId: string | null
  /** Milliseconds spent queued behind earlier stateful commands. */
  queuedMs: number
  startedAt: number
  endedAt: number
  elapsedMs: number
  stateful: boolean
  /** True when this stateful command ran on a replacement shell (prior state lost). */
  stateReset: boolean
  crashExitCode: number | null
  error: string | null
  /** True when the request forced a newly claimed spare terminal. */
  fresh?: boolean
  /** True when the terminal was marked dirty (cwd/env changed by an ordinary command). */
  dirty?: boolean
  /** True when the foreground sentinel arrived before the Job's children exited. */
  hasChildren?: boolean
}

export interface CommandRequest {
  sessionId: string
  workspaceRoot: string
  mode: SandboxMode
  command: string
  /** Default `'unknown'` (stateful). Pass `'stateless'` to use the pool. */
  routing?: RequestRouting
  /** Retain cwd/env/variables for later stateful commands (overrides `routing`). */
  stateful?: boolean
  /** Force a newly claimed spare terminal instead of reusing the bound one. */
  fresh?: boolean
  timeoutMs?: number
  signal?: AbortSignal
}

export type PoolEventType =
  | 'session-activated'
  | 'session-ready'
  | 'session-deactivated'
  | 'session-setup-failed'
  | 'shell-creating'
  | 'shell-ready'
  | 'shell-leased'
  | 'shell-create-failed'
  | 'shell-destroyed'
  | 'shell-destroy-failed'
  | 'shell-crashed'
  | 'command'
  | 'hook-error'

/** Observability event; contains no command output except in `record`. */
export interface PoolEvent {
  type: PoolEventType
  at: number
  key?: PoolKey
  pid?: number
  purpose?: 'pool' | 'stateful'
  reason?: string
  startupMs?: number
  targetReady?: number
  ready?: number
  creating?: number
  leased?: number
  spare?: number
  bound?: number
  exitCode?: number | null
  jobEmptyMs?: number
  error?: string
  record?: CommandRecord
}

export interface SessionStats {
  key: PoolKey
  state: 'starting' | 'active' | 'closing'
  targetReady: number
  /** Warm, unbound spares (same value as `spare`). */
  ready: number
  creating: number
  /** Commands currently executing (busy bound + transient read-only shells). */
  leased: number
  readyPids: number[]
  leasedPids: number[]
  /** PID of the first bound terminal, retained for the legacy stateful field. */
  statefulPid: number | null
  spare: number
  sparePids: number[]
  bound: number
  boundPids: number[]
  boundStates: string[]
  dirty: number
  lastActivityAt: number
  tempDir: string | null
}

/** Scalar snapshot used by tests, hosts and hooks. */
export interface PoolStats {
  activeSessions: number
  targetReady: number
  ready: number
  leased: number
  creating: number
  stateful: number
  /** Warm, unbound spares across all active keys. */
  spare: number
  /** Session-bound terminals across all active keys. */
  bound: number
  /** Bound terminals marked dirty (not reusable for ordinary commands). */
  dirty: number
  sessions: SessionStats[]
}

export interface ShellPoolOptions {
  /**
   * Optional DSH source checkout used only when the package-name imports of
   * the sandbox/FFI modules cannot be resolved (development fallback).
   */
  dshRoot?: string
  /** PowerShell executable or a bare name looked up on PATH. */
  pwshPath?: string
  /** Root under which each session gets its private temp directory. */
  tempRoot?: string
  isolation?: IsolationMode
  /** Legacy alias: when `spareTarget` is omitted, spares = buffer + 1 (0..8). */
  buffer?: number
  /** Warm unbound spares kept per active key (0..16, default 2). */
  spareTarget?: number
  /** Bound terminals allowed per key (1..8, default 1). */
  maxBoundPerSession?: number
  /** Reclaim an idle bound terminal after this many ms (default 60000). */
  idleRetentionMs?: number
  maxSessions?: number
  /** Cap on pool shells (spares + bound + creating + transient) across all keys. */
  maxPoolShells?: number
  /** Deactivate a whole session after this many ms without in-flight work (legacy; default 1 hour). */
  idleRecycleMs?: number
  sweepIntervalMs?: number
  retryDelayMs?: number
  startupTimeoutMs?: number
  commandTimeoutMs?: number
  maxOutputBytes?: number
  pollIntervalMs?: number
  now?: () => number
  onEvent?: (event: PoolEvent) => void
  /** Awaited before `execute` resolves: the attribution/logging seam. */
  onCommand?: (record: CommandRecord) => void | Promise<void>
  onHookError?: (error: unknown, hook: 'onEvent' | 'onCommand') => void
}

interface ResolvedOptions {
  dshRoot: string | undefined
  pwshPath: string
  tempRoot: string
  isolation: IsolationMode
  buffer: number
  spareTarget: number
  maxBoundPerSession: number
  idleRetentionMs: number
  maxSessions: number
  maxPoolShells: number
  idleRecycleMs: number
  sweepIntervalMs: number
  retryDelayMs: number
  startupTimeoutMs: number
  commandTimeoutMs: number
  maxOutputBytes: number
  pollIntervalMs: number
  now: () => number
  onEvent?: (event: PoolEvent) => void
  onCommand?: (record: CommandRecord) => void | Promise<void>
  onHookError?: (error: unknown, hook: 'onEvent' | 'onCommand') => void
}

const DEFAULT_DSH_ROOT = fileURLToPath(new URL('../../deepseek-harness', import.meta.url))

/** Denial dialect of the windows-acl runner, reused from pwsh-sandbox. */
export const WINDOWS_ACL_DENIAL_SIGNATURES: readonly string[] = [
  'access is denied',
  'access to the path',
  'permission denied',
  'operation not permitted',
]

/** Runner-failure rules for the windows-acl dialect. */
export const WINDOWS_ACL_RUNNER_FAILURE_RULES: readonly { allowedExitCodes?: readonly number[]; fatalSignatures: readonly string[] }[] = [
  { allowedExitCodes: [127], fatalSignatures: ['windows-acl-run: '] },
]

// ---------------------------------------------------------------------------
// Options and small helpers
// ---------------------------------------------------------------------------

function integerOption(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`shell pool: ${name} must be an integer in [${min}, ${max}], got ${String(value)}`)
  }
  return value
}

function resolveOptions(options: ShellPoolOptions): ResolvedOptions {
  const buffer = integerOption('buffer', options.buffer ?? 1, 0, 8)
  const spareTarget = integerOption('spareTarget', options.spareTarget ?? buffer + 1, 0, 16)
  const maxBoundPerSession = integerOption('maxBoundPerSession', options.maxBoundPerSession ?? 1, 1, 8)
  const idleRetentionMs = integerOption('idleRetentionMs', options.idleRetentionMs ?? 60_000, 20, 3_600_000)
  const maxSessions = integerOption('maxSessions', options.maxSessions ?? 8, 1, 32)
  const maxPoolShells = integerOption('maxPoolShells', options.maxPoolShells ?? 48, 1, 512)
  const resolved: ResolvedOptions = {
    dshRoot: options.dshRoot === undefined ? undefined : resolve(options.dshRoot),
    pwshPath: options.pwshPath ?? 'pwsh',
    tempRoot: resolve(options.tempRoot ?? join(tmpdir(), 'dsh-shell-pool')),
    isolation: options.isolation ?? 'reset',
    buffer,
    spareTarget,
    maxBoundPerSession,
    idleRetentionMs,
    maxSessions,
    maxPoolShells,
    idleRecycleMs: integerOption('idleRecycleMs', options.idleRecycleMs ?? 3_600_000, 50, 3_600_000),
    sweepIntervalMs: integerOption('sweepIntervalMs', options.sweepIntervalMs ?? 500, 20, 60_000),
    retryDelayMs: integerOption('retryDelayMs', options.retryDelayMs ?? 250, 20, 60_000),
    startupTimeoutMs: integerOption('startupTimeoutMs', options.startupTimeoutMs ?? 20_000, 1_000, 120_000),
    commandTimeoutMs: integerOption('commandTimeoutMs', options.commandTimeoutMs ?? 30_000, 10, 3_600_000),
    maxOutputBytes: integerOption('maxOutputBytes', options.maxOutputBytes ?? 16 * 1024 * 1024, 1_024, 256 * 1024 * 1024),
    pollIntervalMs: integerOption('pollIntervalMs', options.pollIntervalMs ?? 0, 0, 100),
    now: options.now ?? (() => performance.now()),
    ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }),
    ...(options.onCommand === undefined ? {} : { onCommand: options.onCommand }),
    ...(options.onHookError === undefined ? {} : { onHookError: options.onHookError }),
  }
  if (resolved.isolation !== 'reset' && resolved.isolation !== 'subshell') {
    throw new RangeError(`shell pool: isolation must be 'reset' or 'subshell', got ${String(resolved.isolation)}`)
  }
  const minimumShells = resolved.maxSessions * (resolved.spareTarget + resolved.maxBoundPerSession)
  if (resolved.maxPoolShells < minimumShells) {
    throw new RangeError(`shell pool: maxPoolShells (${resolved.maxPoolShells}) must be >= maxSessions * (spareTarget + maxBoundPerSession) = ${minimumShells}`)
  }
  if (resolved.pwshPath.trim().length === 0) throw new RangeError('shell pool: pwshPath must be non-empty')
  return resolved
}

const delayMs = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

function normalizeKey(key: PoolKey): { key: PoolKey; keyId: string } {
  if (key === null || typeof key !== 'object') throw new TypeError('shell pool: key must be an object')
  if (typeof key.sessionId !== 'string' || key.sessionId.trim().length === 0) {
    throw new TypeError('shell pool: sessionId must be a non-empty string')
  }
  if (typeof key.workspaceRoot !== 'string' || key.workspaceRoot.trim().length === 0 || key.workspaceRoot.includes('\0')) {
    throw new TypeError('shell pool: workspaceRoot must be a non-empty path')
  }
  if (key.mode !== 'read-only' && key.mode !== 'workspace-write') {
    throw new TypeError(`shell pool: mode must be 'read-only' or 'workspace-write', got ${String(key.mode)}`)
  }
  if (!isAbsolute(key.workspaceRoot)) {
    throw new TypeError(`shell pool: workspaceRoot must be absolute: ${key.workspaceRoot}`)
  }
  const normalized: PoolKey = { sessionId: key.sessionId, workspaceRoot: resolve(key.workspaceRoot), mode: key.mode }
  return { key: normalized, keyId: JSON.stringify([normalized.sessionId, normalized.workspaceRoot, normalized.mode]) }
}

// ---------------------------------------------------------------------------
// REPL script (PowerShell)
// ---------------------------------------------------------------------------

function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

const STDIN_HELPER_SOURCE = [
  'using System;',
  'using System.Runtime.InteropServices;',
  'namespace DshShellPool {',
  '  public static class Stdio {',
  '    [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr GetStdHandle(int nStdHandle);',
  '    [DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetStdHandle(int nStdHandle, IntPtr hHandle);',
  '    [DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);',
  '    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);',
  '    public static IntPtr NulHandle = IntPtr.Zero;',
  '    static int LastError() { return Marshal.GetLastWin32Error(); }',
  '    public static string RedirectStdinToNul() {',
  '      IntPtr original = GetStdHandle(-10);',
  '      if (original == IntPtr.Zero) return "ERR GetStdHandle " + LastError();',
  '      if (!SetHandleInformation(original, 1, 0)) return "ERR SetHandleInformation " + LastError();',
  '      NulHandle = CreateFileW("NUL", 0x80000000, 3, IntPtr.Zero, 3, 0x80, IntPtr.Zero);',
  '      if (NulHandle == IntPtr.Zero || NulHandle == new IntPtr(-1)) return "ERR CreateFileNul " + LastError();',
  '      if (!SetStdHandle(-10, NulHandle)) return "ERR SetStdHandle " + LastError();',
  '      return "ok";',
  '    }',
  '    public static System.IO.TextReader OpenNulReader() {',
  '      IntPtr h = CreateFileW("NUL", 0x80000000, 3, IntPtr.Zero, 3, 0x80, IntPtr.Zero);',
  '      if (h == IntPtr.Zero || h == new IntPtr(-1)) throw new System.IO.IOException("NUL open failed: " + LastError());',
  '      var safe = new Microsoft.Win32.SafeHandles.SafeFileHandle(h, true);',
  '      var fs = new System.IO.FileStream(safe, System.IO.FileAccess.Read, 128, false);',
  '      return new System.IO.StreamReader(fs, new System.Text.UTF8Encoding(false), false, 128, false);',
  '    }',
  '  }',
  '}',
]

/**
 * C# helpers for the per-command output stream relay. Every bound REPL
 * command gets fresh inheritable stdout/stderr pipe write ends (StdoutPipe /
 * StderrPipe) and a relay thread that copies the pipe to the REPL's original
 * protocol stdout/stderr handles. The REPL closes its own write copies after
 * the command; the relay only sees EOF when every process that inherited the
 * pipe (descendants that actually hold the output stream) has closed it or
 * exited. The sentinel is emitted after both relays reached EOF, so the
 * parent's "sentinel received" is exactly "output streams closed" — matching
 * dsh-pwsh-local/subprocess-local's outputStreamsClosed semantics instead of
 * waiting for the whole Job to become empty.
 */
const OUTPUT_HELPER_SOURCE = [
  'using System;',
  'using System.IO;',
  'using System.Runtime.InteropServices;',
  'using System.Text;',
  'using System.Threading;',
  'using Microsoft.Win32.SafeHandles;',
  'namespace DshShellPool {',
  '  public sealed class PipeEnds {',
  '    public IntPtr Read;',
  '    public IntPtr Write;',
  '    public static PipeEnds Create() {',
  '      IntPtr r; IntPtr w;',
  '      if (!PipeNative.CreatePipe(out r, out w, IntPtr.Zero, 0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());',
  '      PipeNative.SetHandleInformation(r, 1, 0);',
  '      PipeNative.SetHandleInformation(w, 1, 1);',
  '      var p = new PipeEnds(); p.Read = r; p.Write = w; return p;',
  '    }',
  '  }',
  '  public static class PipeNative {',
  '    [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CreatePipe(out IntPtr hReadPipe, out IntPtr hWritePipe, IntPtr lpPipeAttributes, uint nSize);',
  '    [DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);',
  '    [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr hObject);',
  '  }',
  '  public sealed class PipeRelay {',
  '    private readonly Thread thread;',
  '    private readonly ManualResetEventSlim done = new ManualResetEventSlim(false);',
  '    public PipeRelay(IntPtr readHandle, IntPtr targetHandle) {',
  '      thread = new Thread(() => Run(readHandle, targetHandle));',
  '      thread.IsBackground = true;',
  '      thread.Start();',
  '    }',
  '    public bool IsDone { get { return done.IsSet; } }',
  '    public WaitHandle DoneHandle { get { return done.WaitHandle; } }',
  '    public bool Wait(int milliseconds) { return done.Wait(milliseconds); }',
  '    private void Run(IntPtr readHandle, IntPtr targetHandle) {',
  '      try {',
  '        using (var src = new FileStream(new SafeFileHandle(readHandle, true), FileAccess.Read, 4096, false))',
  '        using (var dst = new FileStream(new SafeFileHandle(targetHandle, false), FileAccess.Write, 4096, false)) {',
  '          var buf = new byte[4096];',
  '          while (true) { int n = src.Read(buf, 0, buf.Length); if (n <= 0) break; dst.Write(buf, 0, n); dst.Flush(); }',
  '        }',
  '      } catch { }',
  '      finally { done.Set(); }',
  '    }',
  '  }',
  '  public sealed class OutputProxy : TextWriter {',
  '    private TextWriter target;',
  '    public OutputProxy(TextWriter initial) { target = initial; }',
  '    public override Encoding Encoding { get { return Encoding.UTF8; } }',
  '    public void SetTarget(TextWriter writer) { lock (this) { target = writer; } }',
  '    public override void Write(char value) { TextWriter t = target; if (t != null) t.Write(value); }',
  '    public override void Write(string value) { TextWriter t = target; if (t != null) t.Write(value); }',
  '    public override void Write(char[] buffer, int index, int count) { TextWriter t = target; if (t != null) t.Write(buffer, index, count); }',
  '    public override void WriteLine(string value) { TextWriter t = target; if (t != null) t.WriteLine(value); }',
  '    public override void Flush() { TextWriter t = target; if (t != null) t.Flush(); }',
  '  }',
  '}',
]

const CHILD_AGGREGATE_LINES = [
  '$__errBefore = $Error.Count',
  '$__ok = $false',
  '$__failed = $false',
  'try {',
  '  if ($__cmd.Trim().Length -gt 0) { Invoke-Expression $__cmd; $__ok = $? } else { $__ok = $true }',
  '} catch {',
  '  $__failed = $true',
  "  [Console]::Error.WriteLine('EXC ' + $_.Exception.GetType().Name + ' hr=0x' + $_.Exception.HResult.ToString('X8') + ' :: ' + $_.Exception.Message)",
  '}',
  '$__newErr = $Error.Count - $__errBefore',
  'if ($__newErr -lt 0) { $__newErr = 0 }',
  '$__last = $global:LASTEXITCODE',
  'if ($__failed) { $ec = 1 }',
  'elseif ($__newErr -gt 0 -or -not $__ok) {',
  '  if ($null -ne $__last -and $__last -ne 0) { $ec = [int]$__last } else { $ec = 1 }',
  '} elseif ($null -ne $__last -and $__last -ne 0) { $ec = [int]$__last } else { $ec = 0 }',
]

/** Fixed script run by the one-shot child of `subshell` mode; reads its command from stdin. */
function subshellChildScript(): string {
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    'try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch { }',
    '$__bytes = [IO.MemoryStream]::new()',
    '$__stdin = [Console]::OpenStandardInput()',
    '$__stdin.CopyTo($__bytes)',
    '$__stdin.Dispose()',
    '$__cmd = [Text.Encoding]::UTF8.GetString($__bytes.ToArray())',
    "$ErrorActionPreference = 'Continue'",
    '$global:LASTEXITCODE = $null',
    ...CHILD_AGGREGATE_LINES,
    'exit $ec',
  ].join('\n')
}

function resetFunctionLines(): string[] {
  return [
    'function global:__DSH_Reset {',
    '  if ((Get-Location).ProviderPath -cne $initLoc) { Set-Location -LiteralPath $initLoc }',
    '  $curEnv = @{}',
    '  foreach ($e in Get-ChildItem Env:) { $curEnv[$e.Name] = $e.Value }',
    '  foreach ($k in @($curEnv.Keys)) {',
    "    if (-not $initEnv.ContainsKey($k)) { Remove-Item -LiteralPath ('Env:\\' + $k) -ErrorAction SilentlyContinue }",
    "    elseif ($initEnv[$k] -cne $curEnv[$k]) { Set-Item -LiteralPath ('Env:\\' + $k) -Value $initEnv[$k] -ErrorAction SilentlyContinue }",
    '  }',
    '  foreach ($k in @($initEnv.Keys)) {',
    "    if (-not $curEnv.ContainsKey($k)) { Set-Item -LiteralPath ('Env:\\' + $k) -Value $initEnv[$k] -ErrorAction SilentlyContinue }",
    '  }',
    '}',
  ]
}

function exceptionLines(indent: string): string[] {
  return [
    `${indent}$__failed = $true`,
    `${indent}[Console]::Error.WriteLine('EXC ' + $_.Exception.GetType().Name + ' hr=0x' + $_.Exception.HResult.ToString('X8') + ' :: ' + $_.Exception.Message)`,
  ]
}

/**
 * Build the REPL script for one shell.
 * @param isolation - reset (in-process + snapshot restore), subshell (one child pwsh per command), or stateful (in-process, no reset).
 * @param pwshPath - executable used by subshell children.
 */
export function buildReplScript(isolation: ReplIsolation, pwshPath: string): string {
  const childScript = subshellChildScript()
  const childEncoded = Buffer.from(childScript, 'utf16le').toString('base64')
  const commonPrelude = [
    "$ErrorActionPreference = 'Continue'",
    "$ProgressPreference = 'SilentlyContinue'",
    'try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch { }',
    'try { [Console]::InputEncoding = [Text.UTF8Encoding]::new($false) } catch { }',
    `$pwshPath = ${psQuote(pwshPath)}`,
    '$__dshIn = [Console]::In',
  ]
  // Bound REPLs stay alive across commands and therefore keep the protocol
  // pipe open. Their stdin handle is redirected to NUL and [Console]::In is
  // switched to a NUL reader, so commands and native children never see
  // protocol bytes. The protocol itself is read through the TextReader
  // captured before the redirect.
  const nativePrelude = [
    'Add-Type -TypeDefinition @\'',
    ...STDIN_HELPER_SOURCE,
    "'@",
    'Add-Type -TypeDefinition @\'',
    ...OUTPUT_HELPER_SOURCE,
    "'@",
    '$__stdinResult = [DshShellPool.Stdio]::RedirectStdinToNul()',
    "if ($__stdinResult -ne 'ok') { [Console]::Error.WriteLine('DSH_POOL_STDIN_REDIRECT_FAILED ' + $__stdinResult); exit 97 }",
    'try {',
    '  $global:__DSH_NUL_READER = [DshShellPool.Stdio]::OpenNulReader()',
    '  [Console]::SetIn($global:__DSH_NUL_READER)',
    '} catch {',
    "  [Console]::Error.WriteLine('DSH_POOL_STDIN_REDIRECT_FAILED console-setin ' + $_.Exception.Message); exit 98",
    '}',
    // Keep the protocol writers/handles for sentinel emission and relay target.
    // Clear their inherit flag: commands inherit only the per-command pipes.
    '$__protoOut = [Console]::Out',
    '$__protoErr = [Console]::Error',
    '$__protoOutHandle = [DshShellPool.Stdio]::GetStdHandle(-11)',
    '$__protoErrHandle = [DshShellPool.Stdio]::GetStdHandle(-12)',
    '[void][DshShellPool.PipeNative]::SetHandleInformation($__protoOutHandle, 1, 0)',
    '[void][DshShellPool.PipeNative]::SetHandleInformation($__protoErrHandle, 1, 0)',
    // Stable proxies: PowerShell's host caches Console.Out/Error lazily; the
    // proxy object never changes, only its per-command target does.
    '$__outProxy = [DshShellPool.OutputProxy]::new($__protoOut)',
    '$__errProxy = [DshShellPool.OutputProxy]::new($__protoErr)',
    '[Console]::SetOut($__outProxy)',
    '[Console]::SetError($__errProxy)',
  ]
  const init = [
    '$initLoc = (Get-Location).ProviderPath',
    '$initEnv = @{}',
    'foreach ($e in Get-ChildItem Env:) { $initEnv[$e.Name] = $e.Value }',
  ]
  const reset = isolation === 'stateful' ? [] : resetFunctionLines()
  const start = [
    '$__protoOut.Write("__START__ pid=$PID loc=$initLoc`n")',
    '$__protoOut.Flush()',
    'while ($true) {',
    '  $l = $__dshIn.ReadLine()',
    '  if ($null -eq $l) { break }',
    '  $tab = $l.IndexOf([char]9)',
    '  if ($tab -lt 0) { continue }',
    '  $nonce = $l.Substring(0, $tab)',
    '  $body = $l.Substring($tab + 1)',
    "  if ($body -eq '!exit') { break }",
    "  $__mode = 'r'",
    '  $__enc = $body',
    "  if ($body.Length -ge 2 -and $body[1] -eq ':') { $__mode = $body.Substring(0, 1); $__enc = $body.Substring(2) }",
    "  $__statefulCmd = ($__mode -eq 's')",
    '  $cmd = $null',
    '  try { $cmd = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($__enc)) } catch {',
    "    $__protoErr.WriteLine('DSH_POOL_BAD_FRAME ' + $nonce); $__protoOut.Write(\"`n__DSH_DONE__ $nonce 1 0 0`n\"); $__protoOut.Flush(); continue",
    '  }',
    '  $global:LASTEXITCODE = $null',
    '  $__errBefore = $Error.Count',
    '  $__failed = $false',
    '  $__ok = $false',
    // Per-command output streams: fresh inheritable pipes, relayed to the
    // original protocol handles. Descendants inherit only these write ends.
    '  $__outPipe = [DshShellPool.PipeEnds]::Create()',
    '  $__errPipe = [DshShellPool.PipeEnds]::Create()',
    '  $__outRelay = [DshShellPool.PipeRelay]::new($__outPipe.Read, $__protoOutHandle)',
    '  $__errRelay = [DshShellPool.PipeRelay]::new($__errPipe.Read, $__protoErrHandle)',
    '  [void][DshShellPool.Stdio]::SetStdHandle(-11, $__outPipe.Write)',
    '  [void][DshShellPool.Stdio]::SetStdHandle(-12, $__errPipe.Write)',
    '  $__outWriter = [System.IO.StreamWriter]::new([System.IO.FileStream]::new([Microsoft.Win32.SafeHandles.SafeFileHandle]::new($__outPipe.Write, $false), [System.IO.FileAccess]::Write, 4096, $false), [System.Text.UTF8Encoding]::new($false))',
    '  $__outWriter.AutoFlush = $true',
    '  $__errWriter = [System.IO.StreamWriter]::new([System.IO.FileStream]::new([Microsoft.Win32.SafeHandles.SafeFileHandle]::new($__errPipe.Write, $false), [System.IO.FileAccess]::Write, 4096, $false), [System.Text.UTF8Encoding]::new($false))',
    '  $__errWriter.AutoFlush = $true',
    '  $__outProxy.SetTarget($__outWriter)',
    '  $__errProxy.SetTarget($__errWriter)',
  ]

  let execute: string[]
  if (isolation === 'reset') {
    execute = [
      '  if ($__statefulCmd) {',
      '    try {',
      '      if ($cmd.Trim().Length -gt 0) { Invoke-Expression $cmd; $__ok = $? } else { $__ok = $true }',
      '    } catch {',
      ...exceptionLines('      '),
      '    }',
      '  } else {',
      '    __DSH_Reset',
      '    $global:__DSH_OK = $false',
      '    try {',
      '      if ($cmd.Trim().Length -gt 0) { & { Invoke-Expression $cmd; $global:__DSH_OK = $? } } else { $global:__DSH_OK = $true }',
      '    } catch {',
      ...exceptionLines('      '),
      '      $global:__DSH_OK = $false',
      '    }',
      '    $__ok = [bool]$global:__DSH_OK',
      '  }',
    ]
  } else if (isolation === 'stateful') {
    execute = [
      '  try {',
      '    if ($cmd.Trim().Length -gt 0) { Invoke-Expression $cmd; $__ok = $? } else { $__ok = $true }',
      '  } catch {',
      ...exceptionLines('    '),
      '  }',
    ]
  } else {
    execute = [
      '  if ($__statefulCmd) {',
      '    try {',
      '      if ($cmd.Trim().Length -gt 0) { Invoke-Expression $cmd; $__ok = $? } else { $__ok = $true }',
      '    } catch {',
      ...exceptionLines('      '),
      '    }',
      '  } else {',
      '    try {',
      '      if ($cmd.Trim().Length -gt 0) {',
      '        $psi = [System.Diagnostics.ProcessStartInfo]::new()',
      '        $psi.FileName = $pwshPath',
      "        $psi.ArgumentList.Add('-NoProfile')",
      "        $psi.ArgumentList.Add('-NonInteractive')",
      "        $psi.ArgumentList.Add('-OutputFormat')",
      "        $psi.ArgumentList.Add('Text')",
      "        $psi.ArgumentList.Add('-EncodedCommand')",
      `        $psi.ArgumentList.Add(${psQuote(childEncoded)})`,
      '        $psi.UseShellExecute = $false',
      '        $psi.CreateNoWindow = $true',
      '        $psi.RedirectStandardInput = $true',
      '        $psi.RedirectStandardOutput = $true',
      '        $psi.RedirectStandardError = $true',
      '        $psi.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)',
      '        $psi.StandardErrorEncoding = [Text.UTF8Encoding]::new($false)',
      '        $__p = [System.Diagnostics.Process]::Start($psi)',
      '        $__bytes = [Text.Encoding]::UTF8.GetBytes($cmd)',
      '        $__p.StandardInput.BaseStream.Write($__bytes, 0, $__bytes.Length)',
      '        $__p.StandardInput.Close()',
      '        $__outTask = $__p.StandardOutput.ReadToEndAsync()',
      '        $__errTask = $__p.StandardError.ReadToEndAsync()',
      '        $__p.WaitForExit()',
      '        $__outText = $__outTask.Result',
      '        $__errText = $__errTask.Result',
      "        if ($__outText.Length -gt 0) { [Console]::Out.Write($__outText) }",
      "        if ($__errText.Length -gt 0) { [Console]::Error.Write($__errText) }",
      '        $global:LASTEXITCODE = $__p.ExitCode',
      '        $__p.Dispose()',
      '      }',
      '      $__ok = $true',
      '    } catch {',
      ...exceptionLines('      '),
      '    }',
      '  }',
    ]
  }

  const aggregate = [
    '  $__newErr = $Error.Count - $__errBefore',
    '  if ($__newErr -lt 0) { $__newErr = 0 }',
    '  $__last = $global:LASTEXITCODE',
    '  if ($__failed) { $ec = 1 }',
    '  elseif ($__newErr -gt 0 -or -not $__ok) {',
    '    if ($null -ne $__last -and $__last -ne 0) { $ec = [int]$__last } else { $ec = 1 }',
    '  } elseif ($null -ne $__last -and $__last -ne 0) { $ec = [int]$__last } else { $ec = 0 }',
  ]
  const post = isolation === 'stateful' ? [] : ['  if (-not $__statefulCmd) { __DSH_Reset }']
  // State report: computed after the optional reset. Ordinary commands must be
  // clean afterwards; any remaining cwd/env difference marks the terminal dirty.
  const stateReport = [
    '  $__cwdChanged = [int]((Get-Location).ProviderPath -cne $initLoc)',
    '  $__envChanged = 0',
    '  foreach ($__e in Get-ChildItem Env:) {',
    '    if (-not $initEnv.ContainsKey($__e.Name) -or $initEnv[$__e.Name] -cne $__e.Value) { $__envChanged = 1; break }',
    '  }',
    '  if ($__envChanged -eq 0) { if (@(Get-ChildItem Env:).Count -ne $initEnv.Count) { $__envChanged = 1 } }',
  ]
  // Close the REPL's own write copies, restore the protocol writers, and wait
  // until both relay threads see EOF on the per-command pipes. EOF can only
  // happen after every descendant that inherited an output write end has
  // closed it or exited; descendants that did not inherit it (for example a
  // hidden Start-Process child) do not hold the stream and do not delay us.
  const streamClose = [
    '  $__outProxy.Flush()',
    '  $__errProxy.Flush()',
    '  $__outProxy.SetTarget($null)',
    '  $__errProxy.SetTarget($null)',
    '  $__outWriter.Dispose()',
    '  $__errWriter.Dispose()',
    '  [void][DshShellPool.Stdio]::SetStdHandle(-11, $__protoOutHandle)',
    '  [void][DshShellPool.Stdio]::SetStdHandle(-12, $__protoErrHandle)',
    '  [void][DshShellPool.PipeNative]::CloseHandle($__outPipe.Write)',
    '  [void][DshShellPool.PipeNative]::CloseHandle($__errPipe.Write)',
    '  $__streamWaited = 0',
    // A relay that finishes within this short scheduling grace had no other
    // writer on the pipe (no descendant inherited it). Only a relay still
    // blocked after the grace means a descendant actually held the stream.
    '  if (-not [System.Threading.WaitHandle]::WaitAll([System.Threading.WaitHandle[]]@($__outRelay.DoneHandle, $__errRelay.DoneHandle), 30)) { $__streamWaited = 1 }',
    '  [void]$__outRelay.Wait(-1)',
    '  [void]$__errRelay.Wait(-1)',
  ]
  const sentinel = [
    '  $__protoOut.Write("`n__DSH_DONE__ $nonce $ec $__cwdChanged $__envChanged $__streamWaited`n")',
    '  $__protoOut.Flush()',
    '}',
  ]

  return [
    ...commonPrelude,
    ...nativePrelude,
    ...init,
    ...reset,
    ...start,
    ...execute,
    ...aggregate,
    ...post,
    ...stateReport,
    ...streamClose,
    ...sentinel,
  ].join('\n')
}

/**
 * Render arbitrary text as a single-line ASCII-only PowerShell string
 * expression. Printable ASCII stays in single-quoted literals (with `'`
 * doubled); every other UTF-16 code unit (including LF, CR and TAB) becomes
 * `[string][char]0xXXXX`. The result is safe to feed to `pwsh -Command -`,
 * which parses stdin line by line (so the whole one-shot script must be one
 * line), and whose input encoding is unknown to the parent
 * (read-only/ConstrainedLanguage cannot set `Console.InputEncoding`).
 */
export function psLiteralExpression(text: string): string {
  const parts: string[] = []
  let buffer = ''
  const flush = (): void => {
    if (buffer.length === 0) return
    parts.push(`'${buffer.replaceAll("'", "''")}'`)
    buffer = ''
  }
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    const isSafe = code >= 0x20 && code <= 0x7e
    if (isSafe) {
      buffer += text[index]
    } else {
      flush()
      parts.push(`[string][char]0x${code.toString(16).toUpperCase().padStart(4, '0')}`)
    }
  }
  flush()
  return parts.length === 0 ? "''" : parts.join(' + ')
}

/**
 * Script for a read-only one-shot shell (`pwsh -Command -`, script fed on
 * stdin until EOF). It stays inside ConstrainedLanguage: only cmdlets,
 * language constructs and `[char]`/`[string]`/`[int]`/`[bool]` casts are used,
 * never `[Console]::` or other non-core .NET method calls. The command runs in
 * a child scope, `$Error`/`$?`/`$LASTEXITCODE` are aggregated exactly like the
 * REPL rule, the sentinel is printed with `Write-Output`, and the process
 * exits with the aggregated code. The entire script is ONE line because
 * `pwsh -Command -` executes stdin as interactive input line by line: a
 * multi-line `try {` block would be an incomplete parse and add a spurious
 * error record.
 * @param command - user command text (any Unicode, newlines, tabs, quotes).
 * @param nonce - per-command sentinel nonce.
 */
export function buildOneShotScript(command: string, nonce: string): string {
  const executeLine = "try { if ($cmd.Length -gt 0) { & { Invoke-Expression $cmd; $global:__DSH_OK = $? } } else { $global:__DSH_OK = $true } } catch { $__failed = $true; $global:__DSH_OK = $false; Write-Error ('EXC ' + $_.Exception.Message) }"
  const aggregateLine = 'if ($__failed) { $ec = 1 } elseif ($__newErr -gt 0 -or -not $__ok) { if ($null -ne $__last -and $__last -ne 0) { $ec = [int]$__last } else { $ec = 1 } } elseif ($null -ne $__last -and $__last -ne 0) { $ec = [int]$__last } else { $ec = 0 }'
  const lines = [
    "$ErrorActionPreference = 'Continue'",
    '$ProgressPreference = ' + "'SilentlyContinue'",
    `$cmd = ${psLiteralExpression(command)}`,
    '$global:LASTEXITCODE = $null',
    '$__errBefore = $Error.Count',
    '$__failed = $false',
    '$__ok = $false',
    '$global:__DSH_OK = $false',
    executeLine,
    '$__ok = [bool]$global:__DSH_OK',
    '$__newErr = $Error.Count - $__errBefore',
    'if ($__newErr -lt 0) { $__newErr = 0 }',
    '$__last = $global:LASTEXITCODE',
    aggregateLine,
    `Write-Output ("\`n__DSH_DONE__ ${nonce} " + $ec)`,
    'exit $ec',
  ]
  return lines.join('; ')
}

// ---------------------------------------------------------------------------
// Windows runtime: repository FFI adapters + REPL process management
// ---------------------------------------------------------------------------

type NativeHandle = bigint

/** One native REPL process plus its pipes and Job. */
export interface NativeShell {
  pid: number
  stdinWrite: NativeHandle
  stdoutRead: NativeHandle
  stderrRead: NativeHandle
  process: NativeHandle
  job: NativeHandle
  outBuf: Buffer
  errBuf: Buffer
  seq: number
  base: string
  startupMs: number
  startLine: string
  disposed: boolean
  outputOverflow: boolean
  isolation: IsolationMode
  /** True while this terminal is the session's bound terminal. */
  bound: boolean
  /** Bound terminal lifecycle; meaningless while `bound` is false. */
  boundState: 'idle' | 'busy'
  /** cwd/env changed by an ordinary command without a successful reset. */
  dirty: boolean
  /** A stateful command ran on this terminal (keep it away from ordinary commands). */
  statefulDirty: boolean
  /** A stateful command has run on this terminal since it was claimed. */
  statefulUsed: boolean
  /** Time the terminal last became idle (performance.now scale via options.now). */
  idleSince: number | null
}

interface SessionSandbox {
  sandbox: { token?: NativeHandle; dispose: () => void }
  tempDir: string | null
  workspaceRoot: string
  mode: SandboxMode
}

interface SettledCommand {
  stdout: string
  stderr: string
  exitCode: number
  elapsedMs: number
  completed: boolean
  cwdChanged: boolean
  envChanged: boolean
  /** True when the command's output streams stayed open after it returned (a descendant inherited them and delayed EOF). */
  streamWaited: boolean
}

interface RawResult {
  stdout: string
  stderr: string
  exitCode: number | null
  completed: boolean
  timedOut: boolean
  aborted: boolean
  crashed: boolean
  outputLimitExceeded: boolean
  elapsedMs: number
  crashExitCode: number | null
  hasChildren: boolean
  cwdChanged: boolean
  envChanged: boolean
}

/** Loaded DSH modules plus which resolution path produced them. */
export interface RepoModules {
  acl: any
  ffi: any
  abi: any
  processMod: any
  helpers: any
  koffi: any
  /** `'package'`: package-name subpath imports; `'installed'`: installed lib roots + local compat; `'root'`: dshRoot fallback. */
  source: 'package' | 'installed' | 'root'
}

/**
 * Load the sandbox/FFI modules exactly as the pool runtime does. Exposed for
 * packaging verification and host diagnostics; callers normally use ShellPool.
 * @param dshRoot - optional source-checkout fallback when package-name imports fail.
 * @returns the loaded modules and the resolution path that succeeded.
 */
export async function loadShellPoolModules(dshRoot?: string): Promise<RepoModules> {
  return loadRepo(dshRoot)
}

const repoCache = new Map<string, Promise<RepoModules>>()

/** Package-name subpath specifiers used against an installed DSH. */
export const PACKAGE_MODULE_SPECIFIERS = {
  acl: '@deepseek-ai/dsh-sandbox-windows-acl/src/index.ts',
  win32Root: '@deepseek-ai/dsh-win32-process',
  ffi: '@deepseek-ai/dsh-win32-process/src/ffi.ts',
  abi: '@deepseek-ai/dsh-win32-process/src/abi.ts',
  processMod: '@deepseek-ai/dsh-win32-process/src/process.ts',
  helpers: '@deepseek-ai/dsh-pwsh-sandbox/src/helpers.ts',
} as const

/**
 * Resolve Koffi through the installed `dsh-win32-process` package that owns it
 * as a dependency, not through this bundle's own module path. The bundle-local
 * resolver is a last attempt for environments that hoist dependencies.
 */
function loadKoffiBesideWin32Package(): any {
  for (const specifier of ['@deepseek-ai/dsh-win32-process/package.json', '@deepseek-ai/dsh-sandbox-windows-acl/package.json']) {
    try {
      const packageJsonUrl = import.meta.resolve(specifier)
      return createRequire(packageJsonUrl)('koffi')
    } catch { /* try the next installed package that depends on koffi */ }
  }
  return createRequire(import.meta.url)('koffi')
}

/**
 * Pick one win32-process module plane for FFI and Job calls.
 *
 * In a tsx-run checkout the bare package import inside the ACL `src` modules
 * and our `src/ffi.ts` import resolve to the same module instance, so the
 * source plane is used as-is. In an installed DSH the ACL `src` modules import
 * the package root, which resolves to the published `lib/index.js`, while this
 * file imported the shipped `src`. Koffi rejects redefining a named struct
 * (`DSH_STARTUPINFOW`), so two live planes would fail on first native use.
 * When the identities differ, the root (lib) instance owns FFI and
 * `isJobEmpty`; `src` contributes only the pure `buildCommandLine` and the
 * abi constants (both plain functions/numbers, no koffi types).
 * @param ffiSrc - the `src/ffi.ts` module namespace.
 * @param processSrc - the `src/process.ts` module namespace.
 * @param root - the bare package-root module, or undefined when unavailable.
 * @returns the ffi and process modules to use together.
 */
export function assembleWin32Plane(ffiSrc: any, processSrc: any, root: any | undefined): { ffi: any; processMod: any } {
  if (root === undefined || root.extendWin32ProcessBindings === ffiSrc.extendWin32ProcessBindings) {
    return { ffi: ffiSrc, processMod: processSrc }
  }
  return {
    ffi: root,
    processMod: {
      buildCommandLine: processSrc.buildCommandLine,
      isJobEmpty: root.isJobEmpty,
    },
  }
}

/** Load the DSH modules through package-name subpath exports from the installation. */
async function loadPackageModules(): Promise<RepoModules> {
  const [acl, root, ffiSrc, abi, processSrc, helpers] = await Promise.all([
    import('@deepseek-ai/dsh-sandbox-windows-acl/src/index.ts'),
    import('@deepseek-ai/dsh-win32-process'),
    import('@deepseek-ai/dsh-win32-process/src/ffi.ts'),
    import('@deepseek-ai/dsh-win32-process/src/abi.ts'),
    import('@deepseek-ai/dsh-win32-process/src/process.ts'),
    import('@deepseek-ai/dsh-pwsh-sandbox/src/helpers.ts'),
  ])
  const { ffi, processMod } = assembleWin32Plane(ffiSrc, processSrc, root)
  const koffi = loadKoffiBesideWin32Package()
  return { acl, ffi, abi, processMod, helpers, koffi, source: 'package' }
}

/**
 * Installed-DSH loader. The packaged app ships compiled `lib/index.js` files
 * inside `app.asar`; its `src/*.ts` subpaths cannot be imported there because
 * Node 24 refuses to strip types for files under `node_modules`. The root
 * exports provide AclSandbox plus the public Win32 bindings; the unpublished
 * internal helpers are reproduced in `win32-compat.ts`.
 */
async function loadInstalledModules(): Promise<RepoModules> {
  const acl = await import('@deepseek-ai/dsh-sandbox-windows-acl')
  const koffi = loadKoffiBesideWin32Package()
  const compat = createInstalledWin32(koffi)
  return {
    acl,
    ffi: compat.ffi,
    abi: compat.abi,
    processMod: compat.processMod,
    helpers: compat.helpers,
    koffi,
    source: 'installed',
  }
}

/** Development fallback: load the same sources from a DSH checkout. */
async function loadRepoModules(dshRoot: string): Promise<RepoModules> {
  const url = (relative: string): string => pathToFileURL(join(dshRoot, relative)).href
  const [acl, ffiSrc, abi, processSrc, helpers] = await Promise.all([
    import(url('packages/sandbox/sandbox-windows-acl/src/index.ts')),
    import(url('packages/subprocess/win32-process/src/ffi.ts')),
    import(url('packages/subprocess/win32-process/src/abi.ts')),
    import(url('packages/subprocess/win32-process/src/process.ts')),
    import(url('packages/shell/pwsh-sandbox/src/helpers.ts')),
  ])
  let root: any | undefined
  try {
    root = await import('@deepseek-ai/dsh-win32-process')
  } catch {
    // Without a package-resolution environment only the source plane exists.
    root = undefined
  }
  const { ffi, processMod } = assembleWin32Plane(ffiSrc, processSrc, root)
  const requireFromRepo = createRequire(join(dshRoot, 'packages/subprocess/win32-process/package.json'))
  const koffi = requireFromRepo('koffi')
  return { acl, ffi, abi, processMod, helpers, koffi, source: 'root' }
}

async function loadRepo(dshRoot: string | undefined): Promise<RepoModules> {
  const cacheKey = dshRoot === undefined ? 'packages' : `root:${dshRoot}`
  const cached = repoCache.get(cacheKey)
  if (cached !== undefined) return cached
  const task = (async () => {
    let packageError: unknown
    try {
      return await loadPackageModules()
    } catch (error) {
      packageError = error
    }
    let installedError: unknown
    try {
      return await loadInstalledModules()
    } catch (error) {
      installedError = error
    }
    const fallbackRoot = dshRoot ?? DEFAULT_DSH_ROOT
    try {
      return await loadRepoModules(fallbackRoot)
    } catch (rootError) {
      throw new AggregateError(
        [packageError, installedError, rootError],
        `shell pool: cannot load DSH sandbox modules from source subpaths (${Object.values(PACKAGE_MODULE_SPECIFIERS).join(', ')}), from installed package roots, or from fallback dshRoot ${fallbackRoot}; `
          + `source error: ${messageOf(packageError)}; installed error: ${messageOf(installedError)}; fallback error: ${messageOf(rootError)}`,
      )
    }
  })()
  repoCache.set(cacheKey, task)
  try {
    return await task
  } catch (error) {
    repoCache.delete(cacheKey)
    throw error
  }
}

function findExecutable(nameOrPath: string): Promise<string> {
  if (isAbsolute(nameOrPath) || nameOrPath.includes('\\') || nameOrPath.includes('/')) return Promise.resolve(resolve(nameOrPath))
  return new Promise((resolvePromise, rejectPromise) => {
    execFile('where.exe', [nameOrPath], { windowsHide: true, timeout: 10_000 }, (error, stdout, stderr) => {
      if (error !== null) {
        rejectPromise(new Error(`shell pool: cannot resolve pwsh executable "${nameOrPath}": ${stderr.trim() || error.message}`))
        return
      }
      const first = stdout.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0)
      if (first === undefined) rejectPromise(new Error(`shell pool: "${nameOrPath}" was not found on PATH`))
      else resolvePromise(first)
    })
  })
}

class WindowsRuntime {
  /** Loaded DSH modules, exposed read-only for record classification. */
  readonly m: RepoModules
  private readonly api: any
  private readonly abi: any
  private readonly writeFileRaw: (handle: NativeHandle, data: Buffer, count: number) => number
  private readonly writtenSlot: NativeHandle
  private readonly pwsh: string
  private readonly startupTimeoutMs: number
  private readonly maxOutputBytes: number
  private readonly warnings: string[] = []

  constructor(modules: RepoModules, pwsh: string, startupTimeoutMs: number, maxOutputBytes: number) {
    this.m = modules
    this.abi = modules.abi
    this.api = modules.ffi.extendWin32ProcessBindings(({ kernel32, bind }: any) => {
      const PVOID = modules.koffi.pointer('void')
      const PDWORD = modules.koffi.pointer('uint32')
      const fn = bind(kernel32, 'WriteFile', 'int', [PVOID, PVOID, 'uint32', PDWORD, PVOID])
      return {
        writeFile: (handle: NativeHandle, data: Buffer, count: number): number => {
          if (fn(handle, data, count, this.writtenSlot, null) === 0) return -1
          return modules.ffi.decodeUint32(this.writtenSlot)
        },
      }
    })
    this.writtenSlot = modules.ffi.allocUint32()
    this.writeFileRaw = (handle, data, count) => this.api.writeFile(handle, data, count)
    this.pwsh = pwsh
    this.startupTimeoutMs = startupTimeoutMs
    this.maxOutputBytes = maxOutputBytes
  }

  static async create(options: ResolvedOptions): Promise<WindowsRuntime> {
    const [modules, pwsh] = await Promise.all([loadShellPoolModules(options.dshRoot), findExecutable(options.pwshPath)])
    return new WindowsRuntime(modules, pwsh, options.startupTimeoutMs, options.maxOutputBytes)
  }

  private free(ptr: NativeHandle | null | undefined): void {
    if (ptr !== null && ptr !== undefined && ptr !== 0n) this.m.koffi.free(ptr)
  }

  private throwLast(name: string, detail?: string): never {
    this.m.ffi.throwLastError(this.api, name, detail)
    throw new Error(`shell pool: ${name} failed`)
  }

  private allocPtr(): NativeHandle {
    return this.m.ffi.allocPtrSlot()
  }

  private allocU32(): NativeHandle {
    return this.m.ffi.allocUint32()
  }

  /** Fail-closed session sandbox: private temp per session, workspace grant standing. */
  async createSessionSandbox(workspaceRoot: string, mode: SandboxMode, tempRoot: string): Promise<SessionSandbox> {
    const { acl } = this.m
    if (mode === 'read-only') {
      const sandbox = new acl.AclSandbox({ writableDirs: [], mode: 'read-only' })
      await sandbox.init()
      return { sandbox, tempDir: null, workspaceRoot, mode }
    }
    mkdirSync(tempRoot, { recursive: true })
    const tempDir = mkdtempSync(join(tempRoot, 's-'))
    try {
      const writeSid = acl.workspaceWriteSid(workspaceRoot)
      const tempSid = acl.tempWriteSid(tempDir)
      const sandbox = new acl.AclSandbox({
        writableDirs: [workspaceRoot],
        tempDir,
        mode: 'workspace-write',
        writeSid,
        tempWriteSid: tempSid,
      })
      await sandbox.init()
      return { sandbox, tempDir, workspaceRoot, mode }
    } catch (error) {
      try { rmSync(tempDir, { recursive: true, force: true }) } catch (cleanupError) { this.warnings.push(`temp cleanup failed: ${messageOf(cleanupError)}`) }
      throw error
    }
  }

  async disposeSandbox(sessionSandbox: SessionSandbox): Promise<void> {
    const failures: unknown[] = []
    try {
      sessionSandbox.sandbox.dispose()
    } catch (error) {
      failures.push(error)
    }
    if (sessionSandbox.tempDir !== null) {
      try {
        rmSync(sessionSandbox.tempDir, { recursive: true, force: true })
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'shell pool: sandbox cleanup failed')
  }

  private makePipe(): { read: NativeHandle; write: NativeHandle } {
    const r = this.allocPtr()
    const w = this.allocPtr()
    try {
      if (this.api.createPipe(r, w, null, 0) === 0) this.throwLast('CreatePipe')
      const read = this.m.ffi.decodePtr(r)
      const write = this.m.ffi.decodePtr(w)
      if (read === null || write === null) this.throwLast('CreatePipe', 'null handle')
      return { read, write }
    } finally {
      this.free(r)
      this.free(w)
    }
  }

  private setEnv(name: string, value: string | undefined): void {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }

  /** Create one confined REPL in its own kill-on-close Job and wait for `__START__`. */
  async createShell(sessionSandbox: SessionSandbox, isolation: IsolationMode, cwd: string, parentPid?: number): Promise<NativeShell> {
    const token = sessionSandbox.sandbox.token
    if (token === undefined || token === null || token === 0n) {
      throw new Error('shell pool: sandbox token missing after init (fail-closed: refusing to spawn)')
    }
    const abi = this.abi
    const api = this.api
    const ffi = this.m.ffi
    const stdin = this.makePipe()
    const stdout = this.makePipe()
    const stderr = this.makePipe()
    let si: NativeHandle | undefined
    let pi: NativeHandle | undefined
    let job: NativeHandle | undefined
    let processHandle: NativeHandle | undefined
    let mainThread: NativeHandle | undefined
    const temporarilyCreated: NativeHandle[] = [stdin.read, stdin.write, stdout.read, stdout.write, stderr.read, stderr.write]
    const closeTemporary = (): void => {
      for (const h of temporarilyCreated.splice(0)) {
        try { api.closeHandle(h) } catch (closeError) { this.warnings.push(`close temporary handle failed: ${messageOf(closeError)}`) }
      }
    }
    const savedTmp = process.env.TMP
    const savedTemp = process.env.TEMP
    const t0 = performance.now()
    try {
      for (const h of [stdin.read, stdout.write, stderr.write]) {
        if (api.setHandleInformation(h, abi.HANDLE_FLAG_INHERIT, abi.HANDLE_FLAG_INHERIT) === 0) this.throwLast('SetHandleInformation')
      }
      si = ffi.allocStartupInfo()
      ffi.encodeStartupInfo(si, {
        cb: abi.STARTUPINFOW_SIZE,
        dwFlags: abi.STARTF_USESTDHANDLES | abi.STARTF_USESHOWWINDOW,
        wShowWindow: abi.SW_HIDE,
        hStdInput: stdin.read,
        hStdOutput: stdout.write,
        hStdError: stderr.write,
      })
      job = api.createJobObjectW(null, null)
      if (job === null || job === undefined || job === 0n) this.throwLast('CreateJobObjectW')
      const limits = Buffer.alloc(abi.JOBOBJECT_EXTENDED_LIMIT_SIZE)
      limits.writeUInt32LE(
        abi.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | abi.JOB_OBJECT_LIMIT_BREAKAWAY_OK,
        abi.JOBOBJECT_EXTENDED_LIMIT_FLAGS_OFFSET,
      )
      if (api.setInformationJobObject(job, abi.JobObjectExtendedLimitInformation, limits, limits.length) === 0) {
        this.throwLast('SetInformationJobObject')
      }
      // lpEnvironment stays NULL; TMP/TEMP are changed on this process only
      // for the synchronous CreateProcess call and restored immediately.
      if (sessionSandbox.tempDir !== null) {
        this.setEnv('TMP', sessionSandbox.tempDir)
        this.setEnv('TEMP', sessionSandbox.tempDir)
      }
      pi = ffi.allocProcessInfo()
      // A read-only shell is a pre-spawned one-shot pwsh that reads its whole
      // script from stdin until EOF ("-Command -"); it avoids every non-core
      // .NET call, so it also works in ConstrainedLanguage.
      const scriptArgs = isolation === 'oneshot'
        ? ['-NoProfile', '-NonInteractive', '-Command', '-']
        : ['-NoProfile', '-NonInteractive', '-Command', buildReplScript(isolation, this.pwsh)]
      const commandLine = this.m.processMod.buildCommandLine(this.pwsh, scriptArgs)
      if (api.createProcessAsUserW(
        token, null, commandLine, null, null, 1, abi.CREATE_SUSPENDED, null, cwd, si, pi,
      ) === 0) this.throwLast('CreateProcessAsUserW')
    } catch (error) {
      closeTemporary()
      if (job !== undefined && job !== null && job !== 0n) { try { api.closeHandle(job) } catch { /* job close after failed spawn */ } }
      throw error
    } finally {
      this.setEnv('TMP', savedTmp)
      this.setEnv('TEMP', savedTemp)
      this.free(si)
    }
    const info = ffi.decodeProcessInfo(pi as NativeHandle)
    this.free(pi)
    if (info.hProcess === null || info.hThread === null) {
      closeTemporary()
      try { api.closeHandle(job as NativeHandle) } catch { /* failed spawn cleanup */ }
      throw new Error('shell pool: CreateProcessAsUserW returned null process/thread handles')
    }
    processHandle = info.hProcess
    mainThread = info.hThread
    if (api.assignProcessToJobObject(job as NativeHandle, processHandle) === 0) {
      api.terminateProcess(processHandle, 1)
      api.waitForSingleObject(processHandle, 10_000)
      api.closeHandle(mainThread)
      api.closeHandle(processHandle)
      api.closeHandle(job as NativeHandle)
      closeTemporary()
      this.throwLast('AssignProcessToJobObject')
    }
    if (api.resumeThread(mainThread) === 0xFFFFFFFF) {
      api.terminateProcess(processHandle, 1)
      api.waitForSingleObject(processHandle, 10_000)
      api.closeHandle(mainThread)
      api.closeHandle(processHandle)
      api.closeHandle(job as NativeHandle)
      closeTemporary()
      this.throwLast('ResumeThread')
    }
    api.closeHandle(mainThread)
    mainThread = undefined
    // Parent copies of the child-side pipe ends must close for EOF semantics.
    api.closeHandle(stdin.read); api.closeHandle(stdout.write); api.closeHandle(stderr.write)
    temporarilyCreated.length = 0
    const shell: NativeShell = {
      pid: info.dwProcessId,
      stdinWrite: stdin.write,
      stdoutRead: stdout.read,
      stderrRead: stderr.read,
      process: processHandle as NativeHandle,
      job: job as NativeHandle,
      outBuf: Buffer.alloc(0),
      errBuf: Buffer.alloc(0),
      seq: 0,
      base: randomBytes(12).toString('hex'),
      startupMs: 0,
      startLine: '',
      disposed: false,
      outputOverflow: false,
      isolation,
      bound: false,
      boundState: 'idle',
      dirty: false,
      statefulDirty: false,
      statefulUsed: false,
      idleSince: null,
    }
    processHandle = undefined
    job = undefined
    if (isolation === 'oneshot') {
      // There is no startup handshake: a `-Command -` process reads all of
      // stdin before executing anything. READY therefore means "process
      // created and awaiting its script"; any remaining pwsh initialization
      // is paid when the script is written.
      shell.startupMs = performance.now() - t0
      return shell
    }
    try {
      shell.startupMs = await this.waitStart(shell, t0)
    } catch (error) {
      try { await this.terminate(shell) } catch (killError) { this.warnings.push(`startup kill failed: ${messageOf(killError)}`) }
      this.closeShell(shell)
      throw error
    }
    void parentPid
    return shell
  }

  private async waitStart(shell: NativeShell, spawnAt: number): Promise<number> {
    const deadline = performance.now() + this.startupTimeoutMs
    for (;;) {
      const closed = this.pump(shell)
      const idx = shell.outBuf.indexOf('__START__')
      if (idx >= 0) {
        const end = shell.outBuf.indexOf(0x0a, idx)
        shell.startLine = shell.outBuf.subarray(idx, end < 0 ? shell.outBuf.length : end).toString('utf8').replace(/\r$/, '')
        shell.outBuf = shell.outBuf.subarray(end < 0 ? shell.outBuf.length : end + 1)
        return performance.now() - spawnAt
      }
      if (closed.stdoutClosed || this.isExited(shell)) {
        const err = shell.errBuf.toString('utf8').slice(0, 2000)
        throw new Error(`shell pool: REPL exited before __START__ (pid ${shell.pid}, exit ${String(this.exitCode(shell))}): ${err}`)
      }
      if (performance.now() > deadline) {
        throw new Error(`shell pool: timeout waiting for REPL start (pid ${shell.pid}): ${shell.errBuf.toString('utf8').slice(0, 1000)}`)
      }
      await delayMs(1)
    }
  }

  /** Move available pipe bytes into the shell buffers; report closed pipe ends. */
  pump(shell: NativeShell): { stdoutClosed: boolean; stderrClosed: boolean } {
    if (shell.disposed) return { stdoutClosed: true, stderrClosed: true }
    const readAvail = (handle: NativeHandle): { data?: Buffer; closed?: boolean } => {
      const slot = this.allocU32()
      try {
        if (this.api.peekNamedPipe(handle, null, 0, null, slot, null) === 0) {
          const code = this.api.getLastError()
          if (code === this.abi.ERROR_BROKEN_PIPE || code === this.abi.ERROR_NO_DATA) return { closed: true }
          this.throwLast('PeekNamedPipe', `code ${code}`)
        }
        const avail = this.m.ffi.decodeUint32(slot)
        if (avail === 0) return {}
        const chunk = Buffer.alloc(avail)
        if (this.api.readFile(handle, chunk, avail, slot, null) === 0) {
          const code = this.api.getLastError()
          if (code === this.abi.ERROR_BROKEN_PIPE || code === this.abi.ERROR_NO_DATA) return { closed: true }
          this.throwLast('ReadFile', `code ${code}`)
        }
        return { data: chunk.subarray(0, this.m.ffi.decodeUint32(slot)) }
      } finally {
        this.free(slot)
      }
    }
    const out = readAvail(shell.stdoutRead)
    const err = readAvail(shell.stderrRead)
    if (out.data !== undefined) {
      shell.outBuf = Buffer.concat([shell.outBuf, out.data])
      if (shell.outBuf.length > this.maxOutputBytes) {
        shell.outBuf = Buffer.from(shell.outBuf.subarray(0, this.maxOutputBytes))
        shell.outputOverflow = true
      }
    }
    if (err.data !== undefined) {
      shell.errBuf = Buffer.concat([shell.errBuf, err.data])
      if (shell.errBuf.length > this.maxOutputBytes) {
        shell.errBuf = Buffer.from(shell.errBuf.subarray(0, this.maxOutputBytes))
        shell.outputOverflow = true
      }
    }
    return { stdoutClosed: out.closed === true, stderrClosed: err.closed === true }
  }

  /** Write all bytes to a pipe handle (WriteFile may report short writes). */
  private writeAll(handle: NativeHandle, data: Buffer): void {
    let offset = 0
    while (offset < data.length) {
      const chunk = data.subarray(offset)
      const written = this.writeFileRaw(handle, chunk, chunk.length)
      if (written < 0) this.throwLast('WriteFile(stdin)')
      if (written === 0) throw new Error('shell pool: WriteFile(stdin) wrote 0 bytes')
      offset += written
    }
  }

  /**
   * Send one base64-framed command and return its nonce. The frame carries a
   * mode prefix (`r:` ordinary/reset, `s:` stateful) so one persistent REPL can
   * serve both kinds of command. Bound REPLs keep stdin open; their command
   * stdin is the NUL handle installed by the REPL script.
   */
  sendCommand(shell: NativeShell, command: string, mode: 'reset' | 'stateful' = 'reset', closeStdin = false): string {
    const nonce = `${shell.base}-${shell.seq++}`
    const body = Buffer.from(command, 'utf8').toString('base64')
    const prefix = mode === 'stateful' ? 's:' : 'r:'
    this.writeAll(shell.stdinWrite, Buffer.from(`${nonce}\t${prefix}${body}\n`, 'utf8'))
    if (closeStdin) this.closeStdin(shell)
    return nonce
  }

  /** Feed a one-shot shell its complete script, then close stdin (EOF). */
  sendScript(shell: NativeShell, script: string): void {
    this.writeAll(shell.stdinWrite, Buffer.from(script, 'utf8'))
    this.closeStdin(shell)
  }

  /** Close the parent's stdin write end once; safe to call repeatedly. */
  closeStdin(shell: NativeShell): void {
    if (shell.stdinWrite !== 0n) {
      const handle = shell.stdinWrite
      shell.stdinWrite = 0n
      this.api.closeHandle(handle)
    }
  }

  /** Ask the REPL to leave its loop (best effort; the Job is terminated anyway). */
  sendExit(shell: NativeShell): void {
    if (shell.disposed || shell.stdinWrite === 0n) return
    const frame = Buffer.from(`${shell.base}-x${shell.seq++}\t!exit\n`, 'utf8')
    try { this.writeAll(shell.stdinWrite, frame) } catch { /* REPL may already be gone */ }
  }

  /** Parse the sentinel for `nonce` from stdout; consume through its line. */
  trySettle(shell: NativeShell, nonce: string, t0: number): SettledCommand | undefined {
    const marker = `__DSH_DONE__ ${nonce} `
    let searchFrom = 0
    for (;;) {
      const idx = shell.outBuf.indexOf(marker, searchFrom)
      if (idx < 0) return undefined
      const atLineStart = idx === 0 || shell.outBuf[idx - 1] === 0x0a
      if (!atLineStart) { searchFrom = idx + 1; continue }
      const lineEnd = shell.outBuf.indexOf(0x0a, idx + marker.length)
      if (lineEnd < 0) return undefined
      const tail = shell.outBuf.subarray(idx + marker.length, lineEnd).toString('ascii').trim()
      if (!/^\d+(?: [01] [01](?: [01])?)?$/.test(tail)) { searchFrom = idx + 1; continue }
      const tokens = tail.split(' ')
      let stdoutEnd = idx
      // The REPL emits "\n__DSH_DONE__ ..." right after command output. That
      // leading newline is the separator and is not part of stdout.
      if (stdoutEnd > 0 && shell.outBuf[stdoutEnd - 1] === 0x0a) stdoutEnd -= 1
      const stdout = shell.outBuf.subarray(0, stdoutEnd).toString('utf8')
      shell.outBuf = shell.outBuf.subarray(lineEnd + 1)
      const stderr = shell.errBuf.toString('utf8')
      shell.errBuf = Buffer.alloc(0)
      return {
        stdout,
        stderr,
        exitCode: Number.parseInt(tokens[0] as string, 10),
        elapsedMs: performance.now() - t0,
        completed: true,
        cwdChanged: tokens[1] === '1',
        envChanged: tokens[2] === '1',
        streamWaited: tokens[3] === '1',
      }
    }
  }

  /** Active process count in the shell's Job (the REPL included while alive). */
  jobProcessCount(shell: NativeShell): number {
    if (shell.disposed) return 0
    const information = Buffer.alloc(this.abi.JOBOBJECT_BASIC_ACCOUNTING_SIZE)
    if (this.api.queryInformationJobObject(
      shell.job,
      this.abi.JobObjectBasicAccountingInformation,
      information,
      information.length,
      null,
    ) === 0) {
      this.throwLast('QueryInformationJobObject', 'active process count')
    }
    return information.readUInt32LE(this.abi.JOBOBJECT_BASIC_ACCOUNTING_ACTIVE_PROCESSES_OFFSET)
  }

  /**
   * Number of live descendants of the REPL in its Job. `isJobEmpty` can never
   * be true while the REPL itself is alive, so has-children detection compares
   * the Job's active process count with the REPL's own liveness.
   */
  liveChildCount(shell: NativeShell): number {
    const count = this.jobProcessCount(shell)
    return Math.max(0, count - (this.isExited(shell) ? 0 : 1))
  }

  isExited(shell: NativeShell): boolean {
    if (shell.disposed) return true
    const wait = this.api.waitForSingleObject(shell.process, 0)
    if (wait === this.abi.WAIT_TIMEOUT) return false
    if (wait === 0) return true
    return true
  }

  isAlive(shell: NativeShell): boolean {
    return !this.isExited(shell)
  }

  exitCode(shell: NativeShell): number | null {
    if (shell.disposed) return null
    const slot = this.allocU32()
    try {
      if (this.api.getExitCodeProcess(shell.process, slot) === 0) return null
      return this.m.ffi.decodeUint32(slot)
    } finally {
      this.free(slot)
    }
  }

  /** Terminate the whole Job tree, wait for the REPL and for an empty Job. */
  async terminate(shell: NativeShell): Promise<{ exitCode: number; jobEmptyMs: number }> {
    if (shell.disposed) return { exitCode: 0, jobEmptyMs: 0 }
    const api = this.api
    let terminateCode: number | null = null
    if (api.terminateJobObject(shell.job, 1) === 0) terminateCode = api.getLastError()
    const wait = api.waitForSingleObject(shell.process, 10_000)
    if (wait === 0xFFFFFFFF) this.throwLast('WaitForSingleObject')
    if (wait === this.abi.WAIT_TIMEOUT) throw new Error(`shell pool: REPL pid ${shell.pid} did not exit within 10s of TerminateJobObject`)
    const exitCode = this.exitCode(shell)
    const t0 = performance.now()
    for (;;) {
      let empty = false
      try {
        empty = this.m.processMod.isJobEmpty(api, shell.job) as boolean
      } catch (error) {
        if (terminateCode !== null) throw new Error(`shell pool: TerminateJobObject failed (Win32 ${terminateCode}) for pid ${shell.pid}`)
        throw error
      }
      if (empty) break
      if (performance.now() - t0 > 5_000) throw new Error(`shell pool: job still has active processes 5s after TerminateJobObject (pid ${shell.pid})`)
      await delayMs(5)
    }
    if (terminateCode !== null) throw new Error(`shell pool: TerminateJobObject failed (Win32 ${terminateCode}) for pid ${shell.pid}`)
    return { exitCode: exitCode ?? 0, jobEmptyMs: performance.now() - t0 }
  }

  closeShell(shell: NativeShell): void {
    if (shell.disposed) return
    shell.disposed = true
    for (const handle of [shell.stdinWrite, shell.stdoutRead, shell.stderrRead, shell.process, shell.job]) {
      if (handle === 0n) continue
      try { this.api.closeHandle(handle) } catch (error) { this.warnings.push(`close handle failed: ${messageOf(error)}`) }
    }
    shell.stdinWrite = 0n
  }

  takeWarnings(): string[] {
    return this.warnings.splice(0)
  }
}

// ---------------------------------------------------------------------------
// Pool
// ---------------------------------------------------------------------------

type Waiter = { wake: () => void }

interface Session {
  key: PoolKey
  keyId: string
  state: 'starting' | 'active' | 'closing'
  active: boolean
  sandbox: SessionSandbox | null
  setupPromise: Promise<void> | null
  /** Warm, unbound terminals for this key. */
  spares: NativeShell[]
  /** Bound terminals (idle + busy) for this key. */
  bound: NativeShell[]
  /** Terminals currently executing a command (busy bound + transient oneshot). */
  leased: Set<NativeShell>
  /** Shell creations in progress (spares + on-demand bound + transient). */
  creating: number
  spareCreating: number
  boundCreating: number
  creatingTasks: Set<Promise<unknown>>
  inFlight: number
  waiters: Set<Waiter>
  statefulEverUsed: boolean
  lastActivityAt: number
  idleTimer: NodeJS.Timeout | null
  retryTimer: NodeJS.Timeout | null
  closingPromise: Promise<void> | null
}

/**
 * Keyed pool of pre-warmed confined REPLs with session-bound terminals, a
 * spare pool and idle retention. See the module comment for the protocol and
 * v2 state-machine rules.
 */
export class ShellPool {
  private readonly options: ResolvedOptions
  private runtime: WindowsRuntime | null = null
  private runtimePromise: Promise<WindowsRuntime> | null = null
  private readonly sessions = new Map<string, Session>()
  private readonly destroying = new Map<NativeShell, Promise<void>>()
  private sweepTimer: NodeJS.Timeout | null = null
  private commandSeq = 0
  private disposed = false
  private disposePromise: Promise<void> | null = null

  constructor(options: ShellPoolOptions = {}) {
    this.options = resolveOptions(options)
  }

  /** Snapshot of pool state; safe to call from hooks. */
  stats(): PoolStats {
    const sessions: SessionStats[] = []
    let activeSessions = 0
    let targetReady = 0
    let ready = 0
    let leased = 0
    let creating = 0
    let stateful = 0
    let spare = 0
    let bound = 0
    let dirty = 0
    for (const session of this.sessions.values()) {
      const active = session.state !== 'closing'
      const sessionTarget = active ? this.options.spareTarget : 0
      if (active) activeSessions += 1
      targetReady += sessionTarget
      ready += session.spares.length
      spare += session.spares.length
      leased += session.leased.size
      creating += session.creating
      const liveBound = session.bound.filter((shell) => !shell.disposed)
      bound += liveBound.length
      stateful += liveBound.length
      const dirtyCount = liveBound.filter((shell) => shell.dirty || shell.statefulDirty).length
      dirty += dirtyCount
      sessions.push({
        key: session.key,
        state: session.state === 'closing' ? 'closing' : session.state === 'starting' ? 'starting' : 'active',
        targetReady: sessionTarget,
        ready: session.spares.length,
        creating: session.creating,
        leased: session.leased.size,
        readyPids: session.spares.map((shell) => shell.pid),
        leasedPids: [...session.leased].map((shell) => shell.pid),
        statefulPid: liveBound.length > 0 ? (liveBound[0] as NativeShell).pid : null,
        spare: session.spares.length,
        sparePids: session.spares.map((shell) => shell.pid),
        bound: liveBound.length,
        boundPids: liveBound.map((shell) => shell.pid),
        boundStates: liveBound.map((shell) => shell.dirty ? 'dirty' : shell.statefulDirty ? 'stateful' : shell.boundState),
        dirty: dirtyCount,
        lastActivityAt: session.lastActivityAt,
        tempDir: session.sandbox?.tempDir ?? null,
      })
    }
    return { activeSessions, targetReady, ready, leased, creating, stateful, spare, bound, dirty, sessions }
  }

  private emit(event: PoolEvent): void {
    this.emitEvent(event)
  }

  private emitEvent(event: PoolEvent): void {
    const hook = this.options.onEvent
    if (hook === undefined) return
    try {
      hook(event)
    } catch (error) {
      this.reportHookError(error, 'onEvent')
    }
  }

  private reportHookError(error: unknown, hook: 'onEvent' | 'onCommand'): void {
    if (this.options.onHookError !== undefined) {
      try { this.options.onHookError(error, hook) } catch { /* hook error reporting is best effort */ }
    }
  }

  private eventCounts(session: Session): Pick<PoolEvent, 'targetReady' | 'ready' | 'creating' | 'leased' | 'spare' | 'bound'> {
    return {
      targetReady: session.active && session.state !== 'closing' ? this.options.spareTarget : 0,
      ready: session.spares.length,
      spare: session.spares.length,
      bound: session.bound.filter((shell) => !shell.disposed).length,
      creating: session.creating,
      leased: session.leased.size,
    }
  }

  private poolShellCount(): number {
    // Shells being terminated still own processes until TerminateJobObject and
    // closeShell complete; count them so the global shell cap is never exceeded
    // while replacements are being created.
    let total = this.destroying.size
    for (const session of this.sessions.values()) {
      total += session.spares.length + session.bound.length + session.creating
      for (const shell of session.leased) if (!shell.bound) total += 1
    }
    return total
  }

  private ensureRuntime(): Promise<WindowsRuntime> {
    if (this.runtime !== null) return Promise.resolve(this.runtime)
    if (this.runtimePromise !== null) return this.runtimePromise
    const task = WindowsRuntime.create(this.options).then(async (runtime) => {
      if (this.disposed) {
        this.runtimePromise = null
        throw new Error('shell pool: disposed while initializing runtime')
      }
      this.runtime = runtime
      this.startSweep()
      return runtime
    }, (error) => {
      this.runtimePromise = null
      throw error
    })
    this.runtimePromise = task
    return task
  }

  private startSweep(): void {
    if (this.sweepTimer !== null) return
    this.sweepTimer = setInterval(() => {
      try {
        this.sweep()
      } catch (error) {
        this.reportHookError(error, 'onEvent')
      }
    }, this.options.sweepIntervalMs)
    this.sweepTimer.unref?.()
  }

  /**
   * Probe spares and bound terminals for crashes, reclaim idle bound terminals
   * past `idleRetentionMs`, and refill the spare target.
   */
  private sweep(): void {
    const runtime = this.runtime
    if (runtime === null || this.disposed) return
    const now = this.options.now()
    for (const session of [...this.sessions.values()]) {
      if (session.state !== 'active' || !session.active || session.closingPromise !== null) continue
      for (const shell of [...session.spares]) {
        if (runtime.isAlive(shell) && !shell.disposed) continue
        this.emit({ type: 'shell-crashed', at: Date.now(), key: session.key, pid: shell.pid, purpose: 'pool', reason: 'dead-spare', ...this.eventCounts(session) })
        void this.destroyShell(session, shell, 'dead-spare')
      }
      for (const shell of [...session.bound]) {
        // Busy terminals are owned by the executing command loop, which
        // detects crashes/timeouts and reclaims the whole tree itself.
        if (shell.disposed || shell.boundState === 'busy') continue
        if (!runtime.isAlive(shell)) {
          this.emit({ type: 'shell-crashed', at: Date.now(), key: session.key, pid: shell.pid, purpose: 'pool', reason: 'dead-bound', ...this.eventCounts(session) })
          void this.destroyShell(session, shell, 'crashed')
          continue
        }
        const idleSince = shell.idleSince ?? now
        if (now - idleSince >= this.options.idleRetentionMs) {
          void this.destroyShell(session, shell, 'idle-retention')
        }
      }
      this.ensureSpares(session)
    }
  }

  /** Start creation of spares until this key's spare target is covered. */
  private ensureSpares(session: Session): void {
    if (this.disposed || !session.active || session.state !== 'active' || session.closingPromise !== null) return
    if (this.runtime === null) return
    const target = this.options.spareTarget
    let deficit = target - (session.spares.length + session.spareCreating)
    while (deficit > 0 && this.poolShellCount() < this.options.maxPoolShells) {
      this.spawnSpareShell(session)
      deficit -= 1
    }
  }

  private ensureAllSpares(): void {
    for (const session of this.sessions.values()) this.ensureSpares(session)
  }

  /**
   * Isolation used by pooled shells of a key: workspace-write follows the
   * configured `reset`/`subshell` mode; read-only uses pre-spawned one-shot
   * shells because ConstrainedLanguage blocks REPL stdin isolation and the
   * child-process primitives. Stateful commands are rejected for read-only.
   */
  private poolIsolationFor(session: Session): IsolationMode {
    return session.key.mode === 'read-only' ? 'oneshot' : this.options.isolation
  }

  private scheduleRetry(session: Session): void {
    if (this.disposed || !session.active || session.state !== 'active' || session.closingPromise !== null) return
    if (session.retryTimer !== null) return
    session.retryTimer = setTimeout(() => {
      session.retryTimer = null
      this.ensureSpares(session)
      // Wake demand-created waiters as well (spareTarget: 0 retries).
      this.notifyWaiters(session)
      this.wakeAll()
    }, this.options.retryDelayMs)
    session.retryTimer.unref?.()
  }

  private spawnSpareShell(session: Session): void {
    const runtime = this.runtime
    if (runtime === null) return
    session.creating += 1
    session.spareCreating += 1
    this.emit({ type: 'shell-creating', at: Date.now(), key: session.key, purpose: 'pool', ...this.eventCounts(session) })
    let task: Promise<void> | undefined
    task = (async () => {
      try {
        const shell = await runtime.createShell(session.sandbox as SessionSandbox, this.poolIsolationFor(session), session.key.workspaceRoot)
        if (this.disposed || !session.active || session.state !== 'active' || session.closingPromise !== null) {
          await this.destroyShell(session, shell, 'deactivated')
          return
        }
        if (!runtime.isAlive(shell)) {
          this.emit({ type: 'shell-crashed', at: Date.now(), key: session.key, pid: shell.pid, purpose: 'pool', reason: 'ready-on-arrival' })
          await this.destroyShell(session, shell, 'crashed')
          return
        }
        shell.bound = false
        shell.boundState = 'idle'
        shell.dirty = false
        shell.statefulDirty = false
        shell.statefulUsed = false
        shell.idleSince = null
        session.spares.push(shell)
        this.emit({ type: 'shell-ready', at: Date.now(), key: session.key, pid: shell.pid, purpose: 'pool', startupMs: shell.startupMs, ...this.eventCounts(session) })
        this.touch(session)
        this.notifyWaiters(session)
        this.wakeAll()
      } catch (error) {
        this.emit({ type: 'shell-create-failed', at: Date.now(), key: session.key, purpose: 'pool', error: messageOf(error), ...this.eventCounts(session) })
        this.touch(session)
        this.scheduleRetry(session)
      } finally {
        session.creating -= 1
        session.spareCreating -= 1
        if (task !== undefined) session.creatingTasks.delete(task)
        this.notifyWaiters(session)
        this.wakeAll()
      }
    })()
    session.creatingTasks.add(task)
    void task.catch(() => { /* failures are emitted; this keeps the task from rejecting unhandled */ })
  }

  /**
   * Create a bound terminal on demand when no spare is available (for example
   * with `spareTarget: 0`). The caller must have checked bound capacity; the
   * `boundCreating` reservation is taken synchronously before the first await.
   */
  private async createBoundOnDemand(session: Session, isolation: IsolationMode): Promise<NativeShell | undefined> {
    const runtime = this.runtime
    if (runtime === null) return undefined
    if (this.disposed || !session.active || session.state !== 'active' || session.closingPromise !== null) return undefined
    if (session.bound.length + session.boundCreating >= this.options.maxBoundPerSession) return undefined
    session.boundCreating += 1
    session.creating += 1
    this.emit({ type: 'shell-creating', at: Date.now(), key: session.key, purpose: 'pool', ...this.eventCounts(session) })
    let task: Promise<NativeShell | undefined> | undefined
    task = (async (): Promise<NativeShell | undefined> => {
      try {
        const shell = await runtime.createShell(session.sandbox as SessionSandbox, isolation, session.key.workspaceRoot)
        if (this.disposed || !session.active || session.state !== 'active' || session.closingPromise !== null) {
          await this.destroyShell(session, shell, 'deactivated')
          return undefined
        }
        if (!runtime.isAlive(shell)) {
          this.emit({ type: 'shell-crashed', at: Date.now(), key: session.key, pid: shell.pid, purpose: 'pool', reason: 'ready-on-arrival' })
          await this.destroyShell(session, shell, 'crashed')
          return undefined
        }
        shell.bound = true
        shell.boundState = 'busy'
        shell.dirty = false
        shell.statefulDirty = false
        shell.statefulUsed = false
        shell.idleSince = null
        shell.outputOverflow = false
        shell.outBuf = Buffer.alloc(0)
        shell.errBuf = Buffer.alloc(0)
        session.bound.push(shell)
        session.leased.add(shell)
        session.inFlight += 1
        this.emit({ type: 'shell-ready', at: Date.now(), key: session.key, pid: shell.pid, purpose: 'pool', startupMs: shell.startupMs, ...this.eventCounts(session) })
        this.emit({ type: 'shell-leased', at: Date.now(), key: session.key, pid: shell.pid, purpose: 'pool', ...this.eventCounts(session) })
        this.touch(session)
        return shell
      } catch (error) {
        this.emit({ type: 'shell-create-failed', at: Date.now(), key: session.key, purpose: 'pool', error: messageOf(error), ...this.eventCounts(session) })
        this.touch(session)
        this.scheduleRetry(session)
        return undefined
      } finally {
        session.boundCreating -= 1
        session.creating -= 1
        if (task !== undefined) session.creatingTasks.delete(task)
        this.notifyWaiters(session)
        this.wakeAll()
      }
    })()
    session.creatingTasks.add(task)
    void task.catch(() => { /* failure is emitted and returns undefined */ })
    return task
  }

  /** Create a transient read-only one-shot shell on demand (not bound). */
  private async createTransientOnDemand(session: Session, isolation: IsolationMode): Promise<NativeShell | undefined> {
    const runtime = this.runtime
    if (runtime === null) return undefined
    if (this.disposed || !session.active || session.state !== 'active' || session.closingPromise !== null) return undefined
    if (this.poolShellCount() >= this.options.maxPoolShells) return undefined
    session.creating += 1
    this.emit({ type: 'shell-creating', at: Date.now(), key: session.key, purpose: 'pool', ...this.eventCounts(session) })
    let task: Promise<NativeShell | undefined> | undefined
    task = (async (): Promise<NativeShell | undefined> => {
      try {
        const shell = await runtime.createShell(session.sandbox as SessionSandbox, isolation, session.key.workspaceRoot)
        if (this.disposed || !session.active || session.state !== 'active' || session.closingPromise !== null) {
          await this.destroyShell(session, shell, 'deactivated')
          return undefined
        }
        if (!runtime.isAlive(shell)) {
          this.emit({ type: 'shell-crashed', at: Date.now(), key: session.key, pid: shell.pid, purpose: 'pool', reason: 'ready-on-arrival' })
          await this.destroyShell(session, shell, 'crashed')
          return undefined
        }
        this.prepareBoundBusy(shell, true)
        shell.bound = false
        session.leased.add(shell)
        session.inFlight += 1
        this.emit({ type: 'shell-ready', at: Date.now(), key: session.key, pid: shell.pid, purpose: 'pool', startupMs: shell.startupMs, ...this.eventCounts(session) })
        this.ensureSpares(session)
        this.emit({ type: 'shell-leased', at: Date.now(), key: session.key, pid: shell.pid, purpose: 'pool', ...this.eventCounts(session) })
        this.touch(session)
        return shell
      } catch (error) {
        this.emit({ type: 'shell-create-failed', at: Date.now(), key: session.key, purpose: 'pool', error: messageOf(error), ...this.eventCounts(session) })
        this.touch(session)
        this.scheduleRetry(session)
        return undefined
      } finally {
        session.creating -= 1
        if (task !== undefined) session.creatingTasks.delete(task)
        this.notifyWaiters(session)
        this.wakeAll()
      }
    })()
    session.creatingTasks.add(task)
    void task.catch(() => { /* failure is emitted and returns undefined */ })
    return task
  }

  /** Reset per-claim bound metadata and mark the terminal busy. */
  private prepareBoundBusy(shell: NativeShell, freshClaim: boolean): void {
    if (freshClaim) {
      shell.dirty = false
      shell.statefulDirty = false
      shell.statefulUsed = false
    }
    shell.bound = true
    shell.boundState = 'busy'
    shell.idleSince = null
    shell.outputOverflow = false
    shell.outBuf = Buffer.alloc(0)
    shell.errBuf = Buffer.alloc(0)
  }

  /** Shift the next live spare, destroying dead ones as they are found. */
  private claimAvailableSpare(session: Session): NativeShell | undefined {
    const runtime = this.runtime
    if (runtime === null) return undefined
    while (session.spares.length > 0) {
      const shell = session.spares.shift() as NativeShell
      if (!shell.disposed && runtime.isAlive(shell)) return shell
      this.emit({ type: 'shell-crashed', at: Date.now(), key: session.key, pid: shell.pid, purpose: 'pool', reason: 'dead-spare', ...this.eventCounts(session) })
      void this.destroyShell(session, shell, 'dead-spare')
    }
    return undefined
  }

  /** Announce a lease of a just-claimed shell and refill the spare target. */
  private leaseClaimedShell(session: Session, shell: NativeShell, asBound: boolean): void {
    session.leased.add(shell)
    session.inFlight += 1
    if (asBound) session.bound.push(shell)
    // Refill before announcing the lease so hooks observe creating >= 1.
    this.ensureSpares(session)
    this.emit({ type: 'shell-leased', at: Date.now(), key: session.key, pid: shell.pid, purpose: 'pool', ...this.eventCounts(session) })
    this.touch(session)
  }

  /** Lease an idle bound terminal for one command (its state is kept as-is). */
  private leaseIdleBound(session: Session, shell: NativeShell): void {
    shell.boundState = 'busy'
    shell.idleSince = null
    shell.outputOverflow = false
    shell.outBuf = Buffer.alloc(0)
    shell.errBuf = Buffer.alloc(0)
    session.leased.add(shell)
    session.inFlight += 1
    this.emit({ type: 'shell-leased', at: Date.now(), key: session.key, pid: shell.pid, purpose: 'pool', ...this.eventCounts(session) })
    this.touch(session)
  }

  /**
   * Obtain a fresh bound terminal for this key: claim a spare if one is
   * ready, wait when a spare is already being created, otherwise create a
   * bound terminal on demand (only useful with `spareTarget: 0`). Returns
   * undefined when the caller must wait for capacity or a spare.
   */
  private async startNewBound(session: Session, isolation: IsolationMode): Promise<NativeShell | undefined> {
    if (this.disposed || !session.active || session.state !== 'active' || session.closingPromise !== null) return undefined
    if (session.bound.length + session.boundCreating >= this.options.maxBoundPerSession) return undefined
    const spare = this.claimAvailableSpare(session)
    if (spare !== undefined) {
      this.prepareBoundBusy(spare, true)
      this.leaseClaimedShell(session, spare, true)
      return spare
    }
    // A spare creation is already in flight: wait for it instead of creating
    // a duplicate terminal beyond the spare target.
    if (session.spareCreating > 0) return undefined
    if (this.poolShellCount() >= this.options.maxPoolShells) return undefined
    return await this.createBoundOnDemand(session, isolation)
  }

  private notifyWaiters(session: Session): void {
    for (const waiter of [...session.waiters]) waiter.wake()
  }

  private wakeAll(): void {
    for (const session of this.sessions.values()) this.notifyWaiters(session)
  }

  private waitChange(session: Session, deadlineAt: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) return Promise.resolve()
    return new Promise<void>((done) => {
      let settled = false
      let timer: NodeJS.Timeout | undefined
      const waiter: Waiter = {
        wake: () => {
          if (settled) return
          settled = true
          if (timer !== undefined) clearTimeout(timer)
          signal?.removeEventListener('abort', wakeOnAbort)
          session.waiters.delete(waiter)
          done()
        },
      }
      const wakeOnAbort = (): void => waiter.wake()
      const remaining = Math.max(1, deadlineAt - this.options.now())
      timer = setTimeout(() => waiter.wake(), remaining)
      signal?.addEventListener('abort', wakeOnAbort, { once: true })
      session.waiters.add(waiter)
    })
  }

  private touch(session: Session): void {
    session.lastActivityAt = this.options.now()
    this.scheduleIdle(session)
  }

  /** Legacy whole-session idle recycle (opt-in via `idleRecycleMs`). */
  private scheduleIdle(session: Session): void {
    if (session.idleTimer !== null) {
      clearTimeout(session.idleTimer)
      session.idleTimer = null
    }
    if (this.disposed || !session.active || session.state === 'closing') return
    const idle = this.options.idleRecycleMs
    session.idleTimer = setTimeout(() => {
      session.idleTimer = null
      if (this.disposed || !session.active || session.state === 'closing') return
      if (session.inFlight > 0 || session.leased.size > 0 || session.creating > 0 || session.bound.some((shell) => shell.boundState === 'busy')) {
        this.scheduleIdle(session)
        return
      }
      if (this.options.now() - session.lastActivityAt < idle) {
        this.scheduleIdle(session)
        return
      }
      void this.deactivate(session.key, 'idle').catch((error) => {
        this.emit({ type: 'hook-error', at: Date.now(), key: session.key, error: `idle recycle failed: ${messageOf(error)}` })
      })
    }, idle)
    session.idleTimer.unref?.()
  }

  private async ensureRuntimeForUse(): Promise<WindowsRuntime> {
    if (this.disposed) throw new Error('shell pool: disposed')
    return this.ensureRuntime()
  }

  /**
   * Mark a session active and start warming its spare terminals. Idempotent.
   * @param key - session identity, workspace root and sandbox mode.
   */
  async activate(key: PoolKey): Promise<void> {
    const normalized = normalizeKey(key)
    for (;;) {
      if (this.disposed) throw new Error('shell pool: disposed')
      const existing = this.sessions.get(normalized.keyId)
      if (existing !== undefined) {
        if (existing.state === 'closing') {
          await existing.closingPromise
          continue
        }
        if (existing.setupPromise !== null) await existing.setupPromise
        return
      }
      const runtime = await this.ensureRuntimeForUse()
      if (this.disposed) throw new Error('shell pool: disposed')
      // Re-check after the await: another activate may have inserted the session.
      const raced = this.sessions.get(normalized.keyId)
      if (raced !== undefined) continue
      if (this.countActive() >= this.options.maxSessions) {
        throw new Error(`shell pool: maxSessions (${this.options.maxSessions}) reached; cannot activate session ${normalized.key.sessionId}`)
      }
      const session: Session = {
        key: normalized.key,
        keyId: normalized.keyId,
        state: 'starting',
        active: true,
        sandbox: null,
        setupPromise: null,
        spares: [],
        bound: [],
        leased: new Set(),
        creating: 0,
        spareCreating: 0,
        boundCreating: 0,
        creatingTasks: new Set(),
        inFlight: 0,
        waiters: new Set(),
        statefulEverUsed: false,
        lastActivityAt: this.options.now(),
        idleTimer: null,
        retryTimer: null,
        closingPromise: null,
      }
      this.sessions.set(normalized.keyId, session)
      this.emit({ type: 'session-activated', at: Date.now(), key: session.key, targetReady: this.options.spareTarget, ...this.eventCounts(session) })
      const setup = this.setupSession(session, runtime)
      session.setupPromise = setup
      void setup.catch(() => { /* surfaced through activate/execute */ })
      await setup
      return
    }
  }

  private countActive(): number {
    let count = 0
    for (const session of this.sessions.values()) if (session.state !== 'closing') count += 1
    return count
  }

  private async setupSession(session: Session, runtime: WindowsRuntime): Promise<void> {
    try {
      const sandbox = await runtime.createSessionSandbox(session.key.workspaceRoot, session.key.mode, this.options.tempRoot)
      if (this.disposed || !session.active || session.state === 'closing') {
        await runtime.disposeSandbox(sandbox)
        return
      }
      session.sandbox = sandbox
      session.state = 'active'
      session.lastActivityAt = this.options.now()
      this.emit({ type: 'session-ready', at: Date.now(), key: session.key, ...this.eventCounts(session) })
      this.ensureSpares(session)
      this.notifyWaiters(session)
      this.scheduleIdle(session)
    } catch (error) {
      if (session.state !== 'closing') {
        session.state = 'closing'
        session.active = false
        if (this.sessions.get(session.keyId) === session) this.sessions.delete(session.keyId)
      }
      this.emit({ type: 'session-setup-failed', at: Date.now(), key: session.key, error: messageOf(error) })
      this.wakeAll()
      throw error
    }
  }

  private async ensureSession(keyInput: PoolKey): Promise<Session> {
    const { key, keyId } = normalizeKey(keyInput)
    for (;;) {
      if (this.disposed) throw new Error('shell pool: disposed')
      const existing = this.sessions.get(keyId)
      if (existing === undefined) {
        await this.activate(key)
        continue
      }
      if (existing.state === 'closing') {
        if (existing.closingPromise !== null) await existing.closingPromise
        continue
      }
      if (existing.setupPromise !== null) await existing.setupPromise
      this.touch(existing)
      return existing
    }
  }

  /**
   * Run one command. Resolves with a complete attribution record for every
   * command-level outcome (including timeout, abort, crash and output limit).
   * Rejects only for invalid input, disposal/deactivation races, or
   * confinement/setup failures, in which case no command ran.
   * @param request - command, session key, optional routing/stateful/fresh/timeout/signal.
   */
  async execute(request: CommandRequest): Promise<CommandRecord> {
    if (request === null || typeof request !== 'object') throw new TypeError('shell pool: request must be an object')
    if (typeof request.command !== 'string') throw new TypeError('shell pool: command must be a string')
    if (request.routing !== undefined && request.routing !== 'stateless' && request.routing !== 'stateful' && request.routing !== 'unknown') {
      throw new TypeError(`shell pool: routing must be 'stateless', 'stateful' or 'unknown', got ${String(request.routing)}`)
    }
    if (request.stateful !== undefined && typeof request.stateful !== 'boolean') {
      throw new TypeError(`shell pool: stateful must be a boolean, got ${String(request.stateful)}`)
    }
    if (request.fresh !== undefined && typeof request.fresh !== 'boolean') {
      throw new TypeError(`shell pool: fresh must be a boolean, got ${String(request.fresh)}`)
    }
    const { key } = normalizeKey({ sessionId: request.sessionId, workspaceRoot: request.workspaceRoot, mode: request.mode })
    const timeoutMs = request.timeoutMs ?? this.options.commandTimeoutMs
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError('shell pool: timeoutMs must be a positive finite number')
    }
    if (this.disposed) throw new Error('shell pool: disposed')
    const session = await this.ensureSession(key)
    if (this.disposed) throw new Error('shell pool: disposed')
    const startedHr = this.options.now()
    const startedAt = Date.now()
    const statefulDeclared = request.stateful === true || (request.stateful === undefined && request.routing !== 'stateless')
    const normalized = {
      command: request.command,
      timeoutMs,
      signal: request.signal,
      commandId: `cmd-${++this.commandSeq}-${randomBytes(4).toString('hex')}`,
      startedHr,
      startedAt,
      stateful: statefulDeclared,
      fresh: request.fresh === true,
    }
    return this.executeCommand(session, normalized)
  }

  private makeRecord(
    session: Session,
    base: { commandId: string; command: string; startedHr: number; startedAt: number; queuedMs: number },
    fields: {
      routing: PoolRouting
      isolation: IsolationMode
      stdout: string
      stderr: string
      exitCode: number | null
      completed: boolean
      timedOut: boolean
      aborted: boolean
      crashed: boolean
      outputLimitExceeded: boolean
      pid: number | null
      shellId: string | null
      stateReset: boolean
      crashExitCode: number | null
      error: string | null
      fresh?: boolean
      dirty?: boolean
      hasChildren?: boolean
    },
  ): CommandRecord {
    const endedHr = this.options.now()
    const runtime = this.runtime
    const denialInput = { exitCode: fields.exitCode, stderr: { text: fields.stderr } }
    let denied = false
    let runnerFailed = false
    try {
      if (runtime !== null) {
        denied = fields.exitCode !== null ? (runtime.m.helpers.classifyDenial(denialInput, WINDOWS_ACL_DENIAL_SIGNATURES) as boolean) : false
        runnerFailed = fields.exitCode !== null
          && (runtime.m.helpers.classifyRunnerFailure(fields.exitCode, fields.stderr, WINDOWS_ACL_RUNNER_FAILURE_RULES) as unknown) !== undefined
      }
    } catch { /* classification is advisory; facts default to no denial */ }
    return {
      commandId: base.commandId,
      sessionId: session.key.sessionId,
      workspaceRoot: session.key.workspaceRoot,
      mode: session.key.mode,
      routing: fields.routing,
      isolation: fields.isolation,
      command: base.command,
      stdout: fields.stdout,
      stderr: fields.stderr,
      exitCode: fields.exitCode,
      completed: fields.completed,
      timedOut: fields.timedOut,
      aborted: fields.aborted,
      crashed: fields.crashed,
      outputLimitExceeded: fields.outputLimitExceeded,
      sandbox: { mode: session.key.mode, enforcement: 'partial', denied, runnerFailed },
      pid: fields.pid,
      shellId: fields.shellId,
      queuedMs: base.queuedMs,
      startedAt: base.startedAt,
      endedAt: Date.now(),
      elapsedMs: endedHr - base.startedHr,
      stateful: fields.routing === 'stateful',
      stateReset: fields.stateReset,
      crashExitCode: fields.crashExitCode,
      error: fields.error,
      fresh: fields.fresh === true,
      dirty: fields.dirty === true,
      hasChildren: fields.hasChildren === true,
    }
  }

  /** Emit the command event and await the attribution hook before resolving. */
  private async completeRecord(record: CommandRecord): Promise<CommandRecord> {
    this.emit({ type: 'command', at: Date.now(), key: { sessionId: record.sessionId, workspaceRoot: record.workspaceRoot, mode: record.mode }, record })
    const hook = this.options.onCommand
    if (hook !== undefined) {
      try {
        await hook(record)
      } catch (error) {
        this.reportHookError(error, 'onCommand')
      }
    }
    return record
  }

  /** Remove a shell from the session's spare/bound/leased containers. */
  private detachShell(session: Session, shell: NativeShell): void {
    const spareIndex = session.spares.indexOf(shell)
    if (spareIndex >= 0) session.spares.splice(spareIndex, 1)
    const boundIndex = session.bound.indexOf(shell)
    if (boundIndex >= 0) session.bound.splice(boundIndex, 1)
    session.leased.delete(shell)
    shell.bound = false
  }

  /** Terminate the whole Job tree (TerminateJobObject), then close handles. */
  private async destroyShell(session: Session, shell: NativeShell, reason: string): Promise<void> {
    if (shell.disposed) {
      this.detachShell(session, shell)
      return
    }
    const pending = this.destroying.get(shell)
    if (pending !== undefined) return pending
    // Detach synchronously so stats and waiters observe the reclaim as soon
    // as it is decided; termination itself is awaited below.
    this.detachShell(session, shell)
    const runtime = this.runtime
    const task = (async () => {
      let exitCode: number | null = null
      let jobEmptyMs: number | null = null
      if (runtime !== null) {
        try {
          const result = await runtime.terminate(shell)
          exitCode = result.exitCode
          jobEmptyMs = result.jobEmptyMs
        } catch (error) {
          this.emit({ type: 'shell-destroy-failed', at: Date.now(), key: session.key, pid: shell.pid, reason, error: messageOf(error) })
        }
        try {
          runtime.closeShell(shell)
        } catch (error) {
          this.emit({ type: 'shell-destroy-failed', at: Date.now(), key: session.key, pid: shell.pid, reason, error: `close: ${messageOf(error)}` })
        }
      }
      shell.disposed = true
      this.emit({ type: 'shell-destroyed', at: Date.now(), key: session.key, pid: shell.pid, reason, exitCode, ...(jobEmptyMs === null ? {} : { jobEmptyMs }), ...this.eventCounts(session) })
    })()
    const wrapped = task.finally(() => {
      this.destroying.delete(shell)
      this.ensureAllSpares()
      this.wakeAll()
    })
    this.destroying.set(shell, wrapped)
    return wrapped
  }

  private async executeCommand(session: Session, base: {
    command: string
    timeoutMs: number
    signal?: AbortSignal
    commandId: string
    startedHr: number
    startedAt: number
    stateful: boolean
    fresh: boolean
  }): Promise<CommandRecord> {
    const deadlineAt = base.startedHr + base.timeoutMs
    const statefulDeclared = base.stateful
    const isolation = this.poolIsolationFor(session)
    if (statefulDeclared && session.key.mode === 'read-only') {
      throw new Error('shell pool: stateful commands are not supported in read-only mode (ConstrainedLanguage blocks the persistent REPL stdin isolation); mark pooled-safe commands routing=\'stateless\' or use workspace-write')
    }
    const recordBase = { commandId: base.commandId, command: base.command, startedHr: base.startedHr, startedAt: base.startedAt, queuedMs: 0 }
    const waitingRecord = (aborted: boolean, timedOut: boolean): Promise<CommandRecord> => this.completeRecord(this.makeRecord(session, recordBase, {
      routing: statefulDeclared ? 'stateful' : 'pool', isolation: statefulDeclared ? 'stateful' : isolation,
      stdout: '', stderr: '', exitCode: timedOut ? 1 : null, completed: false, timedOut, aborted, crashed: false, outputLimitExceeded: false,
      pid: null, shellId: null, stateReset: false, crashExitCode: null,
      error: aborted ? 'aborted while waiting for a READY shell' : timedOut ? 'timeout while waiting for a READY shell' : 'no shell leased',
      fresh: base.fresh,
    }))
    const maxBound = this.options.maxBoundPerSession
    let shell: NativeShell | undefined
    for (;;) {
      if (base.signal?.aborted === true) return waitingRecord(true, false)
      if (this.disposed) throw new Error('shell pool: disposed')
      if (session.state === 'closing' || !session.active) throw new Error('shell pool: session was deactivated while waiting for a shell')
      if (session.state !== 'active') {
        const remaining = deadlineAt - this.options.now()
        if (remaining <= 0) return waitingRecord(false, true)
        await this.waitChange(session, deadlineAt, base.signal)
        continue
      }
      if (this.options.now() >= deadlineAt) return waitingRecord(false, true)
      if (isolation === 'oneshot') {
        const spare = this.claimAvailableSpare(session)
        if (spare !== undefined) {
          this.prepareBoundBusy(spare, true)
          spare.bound = false
          this.leaseClaimedShell(session, spare, false)
          shell = spare
          break
        }
        if (session.spareCreating === 0 && session.creating === 0) {
          const created = await this.createTransientOnDemand(session, isolation)
          if (created !== undefined) { shell = created; break }
        }
      } else if (base.fresh) {
        // A fresh request never reuses a bound terminal. With capacity left it
        // claims an additional spare as a new bound terminal; at the bound cap
        // it retires an idle bound terminal first and waits if all are busy.
        if (session.bound.length + session.boundCreating >= maxBound) {
          const idleBound = session.bound.find((candidate) => candidate.boundState === 'idle')
          if (idleBound !== undefined) { await this.destroyShell(session, idleBound, 'fresh-replaced'); continue }
        } else {
          const got = await this.startNewBound(session, isolation)
          if (got !== undefined) { shell = got; break }
        }
      } else if (statefulDeclared) {
        // Stateful commands may reuse a terminal that already ran stateful
        // commands; a dirty terminal (failed reset) is never reused.
        const idleBound = session.bound.find((candidate) => candidate.boundState === 'idle' && !candidate.dirty)
        if (idleBound !== undefined) { this.leaseIdleBound(session, idleBound); shell = idleBound; break }
        const dirtyIdle = session.bound.find((candidate) => candidate.boundState === 'idle' && candidate.dirty)
        if (dirtyIdle !== undefined) { await this.destroyShell(session, dirtyIdle, 'dirty'); continue }
        if (session.bound.length + session.boundCreating < maxBound) {
          const got = await this.startNewBound(session, isolation)
          if (got !== undefined) { shell = got; break }
        }
      } else {
        // Ordinary commands only reuse a clean idle bound terminal. A terminal
        // that ran a stateful command, or whose reset left cwd/env changed, is
        // retired and replaced by a fresh spare.
        const cleanBound = session.bound.find((candidate) => candidate.boundState === 'idle' && !candidate.statefulDirty && !candidate.dirty)
        if (cleanBound !== undefined) { this.leaseIdleBound(session, cleanBound); shell = cleanBound; break }
        const unusable = session.bound.find((candidate) => candidate.boundState === 'idle' && (candidate.statefulDirty || candidate.dirty))
        if (unusable !== undefined) {
          await this.destroyShell(session, unusable, unusable.dirty ? 'dirty' : 'stateful-state')
          continue
        }
        if (session.bound.length + session.boundCreating < maxBound) {
          const got = await this.startNewBound(session, isolation)
          if (got !== undefined) { shell = got; break }
        }
      }
      const remaining = deadlineAt - this.options.now()
      if (remaining <= 0) return waitingRecord(false, true)
      await this.waitChange(session, deadlineAt, base.signal)
    }
    const leasedShell = shell as NativeShell
    const runtime = this.runtime as WindowsRuntime
    const stateReset = statefulDeclared && !leasedShell.statefulUsed && session.statefulEverUsed
    let raw: RawResult | undefined
    let failure: unknown
    try {
      raw = await this.runOnShell(leasedShell, base.command, deadlineAt, base.signal, statefulDeclared)
    } catch (error) {
      failure = error
    } finally {
      session.leased.delete(leasedShell)
      session.inFlight = Math.max(0, session.inFlight - 1)
    }
    const oneshot = leasedShell.isolation === 'oneshot'
    if (raw === undefined) {
      await this.destroyShell(session, leasedShell, 'error')
      this.ensureSpares(session)
      this.touch(session)
      this.notifyWaiters(session)
      throw failure instanceof Error ? failure : new Error(String(failure))
    }
    let dirty = false
    if (raw.completed && !oneshot) {
      if (statefulDeclared) {
        leasedShell.statefulUsed = true
        leasedShell.statefulDirty = true
        session.statefulEverUsed = true
      } else if (raw.cwdChanged || raw.envChanged) {
        leasedShell.dirty = true
        dirty = true
      }
    }
    let reason: string | null = null
    if (!raw.completed) reason = raw.timedOut ? 'timeout' : raw.aborted ? 'aborted' : raw.outputLimitExceeded ? 'output-limit' : 'crashed'
    else if (oneshot) reason = 'used'
    else if (dirty) reason = 'dirty'
    else if (!runtime.isAlive(leasedShell)) reason = 'crashed'
    if (reason !== null) {
      // timeout/abort/dirty/output-limit/crash all reclaim the whole Job tree
      // via destroyShell -> TerminateJobObject; the binding is never reused.
      await this.destroyShell(session, leasedShell, reason)
      this.ensureSpares(session)
    } else {
      leasedShell.boundState = 'idle'
      leasedShell.idleSince = this.options.now()
    }
    this.touch(session)
    this.notifyWaiters(session)
    this.wakeAll()
    const record = this.makeRecord(session, recordBase, {
      routing: statefulDeclared ? 'stateful' : 'pool',
      isolation: statefulDeclared ? 'stateful' : leasedShell.isolation,
      stdout: raw.stdout, stderr: raw.stderr, exitCode: raw.completed ? raw.exitCode : raw.timedOut ? 1 : raw.exitCode,
      completed: raw.completed, timedOut: raw.timedOut, aborted: raw.aborted, crashed: raw.crashed,
      outputLimitExceeded: raw.outputLimitExceeded,
      pid: leasedShell.pid, shellId: leasedShell.base, stateReset, crashExitCode: raw.crashExitCode,
      error: raw.completed ? null : raw.timedOut ? 'command timed out' : raw.aborted ? 'command aborted' : raw.outputLimitExceeded ? 'output limit exceeded' : 'REPL exited before sentinel',
      fresh: base.fresh,
      dirty,
      hasChildren: raw.hasChildren,
    })
    return this.completeRecord(record)
  }

  /**
   * Send one command to the bound terminal and collect its complete output.
   * Persistent REPLs emit the sentinel only after their per-command output
   * streams reached EOF (the relay saw every inherited write end close), so
   * "sentinel received" already means "outputStreamsClosed": descendants that
   * do not hold stdout/stderr (for example a hidden Start-Process child) do
   * not delay the return, while descendants that do hold them keep the relay
   * open until they close the stream. Read-only one-shot shells keep their
   * protocol stdout pipe as the command's stdout, so they wait for that pipe's
   * EOF after the sentinel. The deadline and abort signal still apply while
   * waiting for either.
   */
  private async runOnShell(shell: NativeShell, command: string, deadlineAt: number, signal: AbortSignal | undefined, statefulDeclared: boolean): Promise<RawResult> {
    const runtime = this.runtime as WindowsRuntime
    const t0 = this.options.now()
    shell.outputOverflow = false
    let nonce: string
    if (shell.isolation === 'oneshot') {
      nonce = `${shell.base}-s`
      runtime.sendScript(shell, buildOneShotScript(command, nonce))
    } else {
      // Bound REPLs keep their protocol stdin open for the next frame; the
      // command sees NUL stdin installed by the REPL script.
      nonce = runtime.sendCommand(shell, command, statefulDeclared ? 'stateful' : 'reset', false)
    }
    let aborted = signal?.aborted === true
    const onAbort = (): void => { aborted = true }
    if (signal !== undefined && !aborted) signal.addEventListener('abort', onAbort, { once: true })
    let settled: SettledCommand | undefined
    let trailingOut = ''
    let trailingErr = ''
    const sinkBuffers = (): void => {
      if (shell.outBuf.length > 0) {
        trailingOut += shell.outBuf.toString('utf8')
        shell.outBuf = Buffer.alloc(0)
      }
      if (shell.errBuf.length > 0) {
        trailingErr += shell.errBuf.toString('utf8')
        shell.errBuf = Buffer.alloc(0)
      }
    }
    const partial = (flags: { timedOut?: boolean; aborted?: boolean; crashed?: boolean; outputLimitExceeded?: boolean; crashExitCode?: number | null; hasChildren?: boolean }): RawResult => ({
      stdout: settled === undefined ? shell.outBuf.toString('utf8') : settled.stdout + trailingOut + shell.outBuf.toString('utf8'),
      stderr: settled === undefined ? shell.errBuf.toString('utf8') : settled.stderr + trailingErr + shell.errBuf.toString('utf8'),
      exitCode: null,
      completed: false,
      timedOut: flags.timedOut === true,
      aborted: flags.aborted === true,
      crashed: flags.crashed === true,
      outputLimitExceeded: flags.outputLimitExceeded === true,
      elapsedMs: this.options.now() - t0,
      crashExitCode: flags.crashExitCode ?? null,
      hasChildren: flags.hasChildren === true,
      cwdChanged: settled?.cwdChanged === true,
      envChanged: settled?.envChanged === true,
    })
    const completed = (hasChildren: boolean): RawResult => {
      const s = settled as SettledCommand
      return {
        stdout: s.stdout + trailingOut, stderr: s.stderr + trailingErr, exitCode: s.exitCode,
        completed: true, timedOut: false, aborted: false, crashed: false,
        outputLimitExceeded: false, elapsedMs: this.options.now() - t0, crashExitCode: null,
        hasChildren, cwdChanged: s.cwdChanged, envChanged: s.envChanged,
      }
    }
    try {
      for (;;) {
        const closed = runtime.pump(shell)
        if (settled === undefined) {
          const candidate = runtime.trySettle(shell, nonce, t0)
          if (candidate !== undefined) {
            settled = candidate
            sinkBuffers()
            if (shell.isolation !== 'oneshot') {
              // Output streams already closed at the sentinel (relay EOF).
              // Any Job descendants still alive here did not hold our output
              // pipes; report them for diagnostics but do not wait for them.
              runtime.pump(shell)
              sinkBuffers()
              return completed(settled.streamWaited || runtime.liveChildCount(shell) > 0)
            }
            // One-shot shell: wait for stdout/stderr pipe EOF below.
          }
        } else if (shell.isolation === 'oneshot') {
          sinkBuffers()
          if (closed.stdoutClosed && closed.stderrClosed) {
            return completed(settled.streamWaited || runtime.liveChildCount(shell) > 0)
          }
        }
        if (shell.outputOverflow) return partial({ outputLimitExceeded: true, hasChildren: settled !== undefined })
        if (aborted || signal?.aborted === true) return partial({ aborted: true, hasChildren: settled !== undefined })
        if (this.options.now() >= deadlineAt) return partial({ timedOut: true, hasChildren: settled !== undefined })
        if (settled === undefined && (closed.stdoutClosed || runtime.isExited(shell))) {
          runtime.pump(shell)
          const final = runtime.trySettle(shell, nonce, t0)
          if (final !== undefined) {
            settled = final
            sinkBuffers()
            if (shell.isolation !== 'oneshot') {
              runtime.pump(shell)
              sinkBuffers()
              return completed(settled.streamWaited || runtime.liveChildCount(shell) > 0)
            }
          } else {
            return partial({ crashed: true, crashExitCode: runtime.exitCode(shell) })
          }
        }
        await delayMs(this.options.pollIntervalMs)
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /**
   * Deactivate one session: kill every spare, bound and transient shell
   * (TerminateJobObject on each Job), wait for creation tasks, revoke the
   * private temp grant and remove the temp dir.
   * @param key - session identity to close.
   * @param reason - recorded event reason (`explicit`, `idle`, `dispose`, ...).
   */
  async deactivate(key: PoolKey, reason = 'explicit'): Promise<void> {
    const { key: normalized, keyId } = normalizeKey(key)
    const session = this.sessions.get(keyId)
    if (session === undefined) return
    if (session.closingPromise !== null) return session.closingPromise
    session.state = 'closing'
    session.active = false
    if (session.idleTimer !== null) { clearTimeout(session.idleTimer); session.idleTimer = null }
    if (session.retryTimer !== null) { clearTimeout(session.retryTimer); session.retryTimer = null }
    this.notifyWaiters(session)
    this.wakeAll()
    const closeTask = (async () => {
      try {
        if (session.setupPromise !== null) await session.setupPromise.catch(() => { /* setup failure is reported by activate */ })
        const doomed = new Set<NativeShell>([...session.spares, ...session.bound, ...session.leased])
        await Promise.all([...doomed].map((shell) => this.destroyShell(session, shell, reason)))
        while (session.creatingTasks.size > 0) await Promise.allSettled([...session.creatingTasks])
        if (session.sandbox !== null) {
          try {
            if (this.runtime !== null) await this.runtime.disposeSandbox(session.sandbox)
          } catch (error) {
            this.emit({ type: 'hook-error', at: Date.now(), key: session.key, error: `sandbox cleanup failed: ${messageOf(error)}` })
          }
          session.sandbox = null
        }
      } finally {
        if (this.sessions.get(session.keyId) === session) this.sessions.delete(session.keyId)
        this.emit({ type: 'session-deactivated', at: Date.now(), key: session.key, reason, ...this.eventCounts(session) })
        this.ensureAllSpares()
        this.wakeAll()
      }
    })()
    session.closingPromise = closeTask
    return closeTask
  }

  /**
   * Deactivate every pool key that belongs to `sessionId`.
   * @param sessionId - session whose shells should be reclaimed.
   * @param reason - recorded event reason.
   */
  async deactivateSession(sessionId: string, reason = 'explicit'): Promise<void> {
    const keys: PoolKey[] = []
    for (const session of this.sessions.values()) {
      if (session.key.sessionId === sessionId) keys.push(session.key)
    }
    await Promise.all(keys.map((key) => this.deactivate(key, reason)))
  }

  /** Kill all shells, revoke temp grants and remove temp dirs. Idempotent. */
  async dispose(): Promise<void> {
    if (this.disposePromise !== null) return this.disposePromise
    this.disposed = true
    if (this.sweepTimer !== null) { clearInterval(this.sweepTimer); this.sweepTimer = null }
    const task = (async () => {
      const sessions = [...this.sessions.values()]
      await Promise.allSettled(sessions.map((session) => this.deactivate(session.key, 'dispose')))
      await Promise.allSettled([...this.destroying.values()])
      if (this.runtimePromise !== null) {
        try { await this.runtimePromise } catch { /* runtime failed to initialize: nothing to clean */ }
      }
      this.runtime = null
      this.runtimePromise = null
    })()
    this.disposePromise = task
    return task
  }
}
