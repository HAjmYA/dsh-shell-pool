/**
 * Host plugin entry for DeepSeek Harness.
 *
 * Function-plugin form (no default export): `name` + `inject` + `Config` +
 * `apply`. Config is validated by schemastery. `apply` registers a `shellPool`
 * service value and a lifecycle effect that disposes the pool; it does not
 * spawn anything until a session is activated.
 *
 * The plugin does not replace `ctx.shell` or mount itself into a preset: that
 * realm/provider wiring is owned by the host integration. It only exposes the
 * pool (and `shell-pool/event`, `shell-pool/command` events) for that wiring.
 */

import { tmpdir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { ShellPool } from './core.ts'

export const name = 'shell-pool'
export const inject = []

/** Validated plugin configuration. See {@link ShellPoolOptions} for semantics. */
export const Config = z.object({
  isolation: z.union([z.const('reset'), z.const('subshell')]).default('reset'),
  buffer: z.number().step(1).min(0).max(8).default(1),
  // v2 state machine: warm unbound spares per key, bound terminals per key,
  // and idle retention for bound terminals (ms).
  spareTarget: z.natural().min(0).max(16).default(2),
  maxBoundPerSession: z.natural().min(1).max(8).default(1),
  idleRetentionMs: z.natural().min(20).max(3_600_000).default(60_000),
  maxSessions: z.natural().min(1).max(32).default(8),
  maxPoolShells: z.natural().min(1).max(512).default(48),
  // Legacy whole-session recycle. One hour by default so idleRetentionMs
  // governs bound terminals instead of the whole session disappearing first.
  idleRecycleMs: z.natural().min(50).max(3_600_000).default(3_600_000),
  sweepIntervalMs: z.natural().min(20).max(60_000).default(500),
  retryDelayMs: z.natural().min(20).max(60_000).default(250),
  startupTimeoutMs: z.natural().min(1_000).max(120_000).default(20_000),
  commandTimeoutMs: z.natural().min(10).max(3_600_000).default(30_000),
  maxOutputBytes: z.natural().min(1_024).max(268_435_456).default(16_777_216),
  pollIntervalMs: z.natural().min(0).max(100).default(0),
  pwshPath: z.string().default('pwsh'),
  tempRoot: z.string().default(join(tmpdir(), 'dsh-shell-pool')),
  // Optional development fallback only: the core resolves the DSH modules by
  // package-name subpath imports from the installation first.
  dshRoot: z.string(),
})

/**
 * Validate raw config and enforce cross-field rules the schema cannot express.
 * @param {object} [config] - raw plugin config (already schema-validated or not).
 * @returns {object} resolved config.
 */
export function resolveHostConfig(config) {
  const resolved = Config(config ?? {})
  const minimumShells = resolved.maxSessions * (resolved.spareTarget + resolved.maxBoundPerSession)
  if (resolved.maxPoolShells < minimumShells) {
    throw new RangeError(
      `shell-pool: maxPoolShells (${resolved.maxPoolShells}) must be >= maxSessions * (spareTarget + maxBoundPerSession) = ${minimumShells}`,
    )
  }
  if (resolved.pwshPath.trim().length === 0) throw new RangeError('shell-pool: pwshPath must be non-empty')
  if (resolved.tempRoot.trim().length === 0) throw new RangeError('shell-pool: tempRoot must be non-empty')
  if (resolved.dshRoot !== undefined && resolved.dshRoot.trim().length === 0) throw new RangeError('shell-pool: dshRoot must be non-empty when provided')
  return resolved
}

/**
 * Register the pool as `shellPool`. All resources are bound to the plugin
 * fiber: the `ctx.effect` disposer runs before `ctx.provide`'s own disposer
 * (effect order is LIFO), so dependent plugins have unloaded first and the
 * pool is torn down before the service disappears.
 * @param {object} ctx - Cordis context.
 * @param {object} [config] - raw or validated plugin config.
 */
export function apply(ctx, config) {
  const resolved = resolveHostConfig(config)
  const pool = new ShellPool({
    dshRoot: resolved.dshRoot,
    pwshPath: resolved.pwshPath,
    tempRoot: resolved.tempRoot,
    isolation: resolved.isolation,
    buffer: resolved.buffer,
    spareTarget: resolved.spareTarget,
    maxBoundPerSession: resolved.maxBoundPerSession,
    idleRetentionMs: resolved.idleRetentionMs,
    maxSessions: resolved.maxSessions,
    maxPoolShells: resolved.maxPoolShells,
    idleRecycleMs: resolved.idleRecycleMs,
    sweepIntervalMs: resolved.sweepIntervalMs,
    retryDelayMs: resolved.retryDelayMs,
    startupTimeoutMs: resolved.startupTimeoutMs,
    commandTimeoutMs: resolved.commandTimeoutMs,
    maxOutputBytes: resolved.maxOutputBytes,
    pollIntervalMs: resolved.pollIntervalMs,
    onEvent: (event) => {
      try {
        ctx.emit('shell-pool/event', event)
      } catch {
        // A host listener must not break pool bookkeeping; core event hooks
        // are observational. Command attribution uses the awaited onCommand.
      }
    },
    onCommand: (record) => {
      ctx.emit('shell-pool/command', record)
    },
  })
  ctx.provide('shellPool', pool)
  ctx.effect(() => async () => {
    await pool.dispose()
  }, 'dsh-shell-pool pool disposal')
}
