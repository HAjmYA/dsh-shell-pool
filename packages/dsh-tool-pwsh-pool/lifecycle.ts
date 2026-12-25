/**
 * Optional Session lifecycle wiring for the pooled pwsh tool:
 * `session/created` can pre-warm a pool key (opt-in) and `session/disposed`
 * reclaims every pool key owned by the disposed Session (opt-in, default on).
 *
 * Lazy activation is already built into `ShellPool.execute` (it activates the
 * key on first use), so pre-warming only removes first-command latency. The
 * Host-side wiring here is deliberately contained: every failure is reported
 * through `warn` and none of the listeners throws, because a synchronous
 * `session/created` listener throw would veto Session creation.
 */

import type { PoolKey, SandboxMode as PoolSandboxMode } from '../dsh-shell-pool/core.ts'

/** Minimal Session surface these listeners read. */
export interface LifecycleSession {
  id: string
}

/** Sandbox policy facts `resolve` returns for lifecycle decisions. */
export interface LifecyclePolicy {
  mode: 'read-only' | 'workspace-write' | 'danger-full-access'
  workspaceRoot: string
}

/** Pool operations the lifecycle wiring calls. */
export interface LifecyclePool {
  activate(key: PoolKey): Promise<void>
  deactivateSession(sessionId: string, reason?: string): Promise<void>
}

/** Host services the lifecycle wiring reads (structurally typed for tests). */
export interface LifecycleContext {
  shellPool: LifecyclePool
  sandboxPolicy: {
    resolve(request: { session?: LifecycleSession }): LifecyclePolicy
  }
  on(event: 'session/created' | 'session/disposed', listener: (session: LifecycleSession) => void): () => void
}

/** Configuration of {@link attachPoolLifecycle}. */
export interface PoolLifecycleOptions {
  /** Warm the Session's confined pool key when `session/created` fires. Default false. */
  prewarmOnSessionCreated: boolean
  /** Reclaim all pool keys of the Session when `session/disposed` fires. Default true. */
  deactivateOnSessionDisposed: boolean
  /** Receives non-fatal lifecycle failures; defaults to dropping them. */
  warn?: (message: string) => void
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** The confined pool key for a Session, or undefined when its mode cannot run in the pool. */
export function poolKeyForSession(ctx: Pick<LifecycleContext, 'sandboxPolicy'>, session: LifecycleSession): PoolKey | undefined {
  const policy = ctx.sandboxPolicy.resolve({ session })
  if (policy.mode !== 'read-only' && policy.mode !== 'workspace-write') return undefined
  const mode: PoolSandboxMode = policy.mode
  return { sessionId: String(session.id), workspaceRoot: policy.workspaceRoot, mode }
}

/**
 * Register the Session lifecycle listeners on the plugin fiber.
 * @param ctx - host services (`shellPool`, `sandboxPolicy`, `on`).
 * @param options - which lifecycle reactions to install and where failures go.
 * @returns a disposer removing both listeners (Cordis also disposes them with the fiber).
 */
export function attachPoolLifecycle(ctx: LifecycleContext, options: PoolLifecycleOptions): () => void {
  const warn = options.warn ?? (() => {})
  const offCreated = options.prewarmOnSessionCreated
    ? ctx.on('session/created', (session) => {
      let key: PoolKey | undefined
      try {
        key = poolKeyForSession(ctx, session)
      } catch (error) {
        warn(`pwsh-pool: cannot resolve sandbox policy for session ${String(session.id)}; prewarm skipped: ${messageOf(error)}`)
        return
      }
      if (key === undefined) return
      void ctx.shellPool.activate(key).catch((error: unknown) => {
        warn(`pwsh-pool: prewarm failed for session ${String(session.id)}: ${messageOf(error)}`)
      })
    })
    : () => {}
  const offDisposed = options.deactivateOnSessionDisposed
    ? ctx.on('session/disposed', (session) => {
      void ctx.shellPool.deactivateSession(String(session.id), 'session-disposed').catch((error: unknown) => {
        warn(`pwsh-pool: deactivation failed for session ${String(session.id)}: ${messageOf(error)}`)
      })
    })
    : () => {}
  return () => {
    offCreated()
    offDisposed()
  }
}
