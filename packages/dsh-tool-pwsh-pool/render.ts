/**
 * Model-facing rendering for the pooled pwsh tool. Adapted from
 * `@deepseek-ai/dsh-tool-pwsh/src/render.ts` (`renderPwshResult`): stdout, a
 * marked stderr section, sandbox denial/runner-failure markers (with the
 * same-turn escalation hint), then timeout/abort/crash/output-limit markers and
 * the exit-status marker last. Non-zero exits are reported, not errored.
 *
 * Differences from the upstream renderer:
 * - Streams carry no spill path: the pool core caps each captured stream at
 *   `maxOutputBytes` and reports `outputLimitExceeded` instead of spilling.
 * - A pool-only outcome (crashed shell, output limit) has no numeric exit code,
 *   so it gets an explicit marker instead of `[exit code: null]`.
 */

import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { escalationHintMarker, sandboxDenialMarker } from '@deepseek-ai/dsh-sandbox'

/** One captured stream as the foreground result schema carries it. */
export interface PwshPoolStream {
  text: string
  truncated: boolean
  spillPath?: string
}

/** Sandbox facts carried on a pooled command result. */
export interface PwshPoolSandboxInfo {
  mode: string
  denied: boolean
  enforcement?: string
  runnerFailed?: boolean
}

/** Everything {@link renderPwshPoolResult} reads from a canonical result value. */
export interface RenderablePwshPoolResult {
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  aborted: boolean
  /** True when the REPL process exited before its completion sentinel. */
  crashed?: boolean
  /** True when captured output crossed the pool's byte cap and the shell was killed. */
  outputLimitExceeded?: boolean
  /** The reason an outside kill gave, when one applies. */
  stopped?: string
  timeoutMs: number
  stdout: PwshPoolStream
  stderr: PwshPoolStream
  sandbox?: PwshPoolSandboxInfo
}

/** Append the truncation notice when a stream is marked truncated. */
function streamText(output: PwshPoolStream): string {
  if (!output.truncated) return output.text
  return `${output.text}\n[output truncated; full output: ${output.spillPath ?? '(unavailable)'}]`
}

/**
 * Shape one finished pooled command into the text the model sees.
 * @param result - the adapted foreground result.
 * @param escalationModes - the wider modes this call can still escalate to;
 *   non-empty adds the same-turn escalation hint after a denial marker.
 * @returns the model-facing text: output body (or `(no output)`), then any
 *   denial/timeout/abort/crash/output-limit/signal/exit markers, each on its own line.
 */
export function renderPwshPoolResult(
  result: RenderablePwshPoolResult,
  escalationModes: readonly SandboxMode[] = [],
): string {
  const out = streamText(result.stdout)
  const err = streamText(result.stderr)

  let body = out
  if (err.length > 0) {
    // Single newline between sections (stdout usually ends with one already).
    if (body.length > 0 && !body.endsWith('\n')) body += '\n'
    body += `[stderr]\n${err}`
  }
  if (body.length === 0) body = '(no output)'

  const markers: string[] = []
  if (result.sandbox?.runnerFailed === true) {
    markers.push(`[sandbox: the sandbox runner itself failed under ${result.sandbox.mode} mode — the command did not run; this is a sandbox problem, not a command failure]`)
  } else if (result.sandbox?.denied === true) {
    markers.push(sandboxDenialMarker(result.sandbox.mode as SandboxMode))
    // Hint only when this call still has a supported wider mode.
    if (escalationModes.length > 0) markers.push(escalationHintMarker('command'))
  }
  // A command may trap the termination and exit 0 after timeout; still report interruption.
  if (result.timedOut) markers.push(`[timed out after ${result.timeoutMs}ms]`)
  if (result.stopped !== undefined) markers.push(`[stopped: ${result.stopped}]`)
  if (result.aborted) markers.push('[aborted]')
  // Keep the exit marker last because parseExitStatus anchors there.
  if (result.signal !== null) {
    markers.push(`[killed by signal: ${result.signal}]`)
  } else if (result.crashed === true) {
    markers.push('[shell crashed before completing the command; the captured output is incomplete]')
  } else if (result.outputLimitExceeded === true) {
    markers.push('[output limit exceeded; the shell was terminated and the captured output is incomplete]')
  } else if (result.exitCode !== null && result.exitCode !== 0) {
    markers.push(`[exit code: ${result.exitCode}]`)
  }
  if (markers.length === 0) return body

  if (!body.endsWith('\n')) body += '\n'
  return body + markers.join('\n')
}
