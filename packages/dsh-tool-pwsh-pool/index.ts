/**
 * Pooled `pwsh` tool for DeepSeek Harness.
 *
 * Function-plugin form: `name` + `inject` + `Config` + `apply` (no default
 * export). The tool registers under the normal name `pwsh` and replaces the
 * upstream tool-pwsh inside the profile that stacks this bundle. It does not
 * touch `ctx.shell`: commands go to the Host `shellPool` service
 * (`@local/dsh-shell-pool`) with explicit `routing: 'stateless'`, after the
 * calling Session's sandbox policy resolves the mode and workspace root.
 *
 * Attribution: the pool core awaits its `onCommand(record)` hook before
 * `execute` resolves. This tool adapts that exact `CommandRecord` into the
 * canonical foreground result and projects it as `output.presentationMeta`.
 * The agent loop appends the single `tool/result` event whose message content
 * is the rendered text and whose `meta.commandRecord` is the same record.
 * `presentationMeta` — not a direct `Session.append` — is the session-log hook:
 * `Session.append` rejects no unknown event at write time, but the persistence
 * read path refuses unknown non-ignorable event types, and tool/result is the
 * published home for tool results. See `VERIFICATION.md` for the evidence.
 */

import { isAbsolute, resolve as resolvePath } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { defineTool, TOOL_ABORTED, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, TerminalCallView, ToolDefinition, ToolResult, ToolResultView, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { ESCALATION_SCHEMA_FIELDS, approveEscalation, validateEscalationArgs } from '@deepseek-ai/dsh-sandbox'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { parseExitStatus } from '@deepseek-ai/dsh-shell'
import type { CommandRecord, CommandRequest, PoolKey, SandboxMode as PoolSandboxMode } from '../dsh-shell-pool/core.ts'
import { renderPwshPoolResult } from './render.ts'
import type { RenderablePwshPoolResult } from './render.ts'
import { attachPoolLifecycle } from './lifecycle.ts'

export const name = 'tool-pwsh-pool'
export const inject = ['tools', 'shellPool', 'sandboxPolicy']

/** Configuration for the pooled pwsh tool. */
export interface Config {
  /**
   * Expose `run_in_background`. First release is foreground-only: `false` is
   * the default and `true` is rejected at load (background jobs are not
   * implemented by the pool backend yet).
   */
  enableRunInBackground?: boolean
  /** Deadline in milliseconds when the model omits `timeoutMs` (default 30000). */
  timeoutMs?: number
  /**
   * Pre-warm the Session's confined pool key on `session/created` (default
   * false). Lazy activation on the first pooled command always works; enabling
   * this removes the first-command warm-up latency. Toggle after verifying the
   * lifecycle events in the target profile.
   */
  prewarmOnSessionCreated?: boolean
  /** Reclaim the Session's pool keys on `session/disposed` (default true). */
  deactivateOnSessionDisposed?: boolean
}

/** Runtime configuration schema for the pooled pwsh tool plugin. */
export const Config: z<Config> = z.object({
  enableRunInBackground: z.boolean().default(false),
  timeoutMs: z.natural().min(10).max(3_600_000).default(30_000),
  prewarmOnSessionCreated: z.boolean().default(false),
  deactivateOnSessionDisposed: z.boolean().default(true),
})

/** Schema-resolved configuration with every default applied. */
export interface ResolvedToolConfig {
  enableRunInBackground: boolean
  timeoutMs: number
  prewarmOnSessionCreated: boolean
  deactivateOnSessionDisposed: boolean
}

/**
 * Validate raw config and reject combinations this release cannot honor.
 * @param config - raw plugin config.
 * @returns resolved config with defaults applied.
 */
export function resolveToolConfig(config: Config = {}): ResolvedToolConfig {
  const resolved = Config(config ?? {}) as ResolvedToolConfig
  if (resolved.enableRunInBackground) {
    throw new RangeError('dsh-tool-pwsh-pool: enableRunInBackground is not supported in this release; the pooled pwsh tool is foreground-only')
  }
  return resolved
}

/** Pool facts the tool service needs (structurally typed for tests). */
export interface PwshPoolService {
  execute(request: CommandRequest): Promise<CommandRecord>
  activate(key: PoolKey): Promise<void>
  deactivateSession(sessionId: string, reason?: string): Promise<void>
}

/** The subset of the approval service `approveEscalation` calls. */
interface ApprovalService {
  request(request: {
    agent: unknown
    toolName: string
    callId: unknown
    reason: string
    displayReason?: { readonly en: string; readonly [locale: string]: string }
    signal?: AbortSignal
  }): Promise<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'>
}

/** The subset of the working-directory service the tool reads. */
interface WorkingDirectoryService {
  ensure(agent: unknown, signal?: AbortSignal): Promise<string | undefined> | string | undefined
}

/** Host services this plugin reads. Injected services are listed in {@link inject}. */
export interface RuntimeContext {
  tools: { register(definition: ToolDefinition): () => void }
  shellPool: PwshPoolService
  sandboxPolicy: {
    resolve(request: { session?: unknown; parent?: unknown }): SandboxExecutionPolicy
  }
  /** Optional service lookup (`approval`, `workingDirectory`). */
  get(name: string): unknown
  /** Session lifecycle events, used for optional pre-warm and disposal reclamation. */
  on(event: 'session/created' | 'session/disposed', listener: (session: { id: string }) => void): () => void
  logger?: { warn(message: string): void }
}

/** Parsed tool args; execute validates value constraints absent from ParameterSchemaSpec. */
interface PwshPoolToolArgs {
  command: string
  /** The model schema requires this label, but execution accepts its omission. */
  description?: string
  timeoutMs?: number
  workdir?: string
  /** Retain cwd/env/variables for later stateful calls on this Session. */
  stateful?: boolean
  /** Force a newly claimed spare terminal instead of reusing the bound one. */
  fresh?: boolean
  sandbox_permissions?: string
  justification?: string
}

/**
 * The canonical foreground result of one pooled pwsh call (the `output.schema`
 * value shape). `commandRecord` carries the full pool attribution record.
 */
export interface PwshPoolForegroundResult {
  cwd: string
  kind: 'foreground'
  exitCode: number | null
  signal: null
  timedOut: boolean
  aborted: boolean
  timeoutMs: number
  stdout: { text: string; truncated: boolean; spillPath?: string }
  stderr: { text: string; truncated: boolean; spillPath?: string }
  sandbox: { mode: string; denied: boolean; enforcement?: string; runnerFailed?: boolean }
  commandRecord: CommandRecord
}

/** Wider modes a denied read-only call can still escalate to in this backend. */
const ESCALATABLE_MODES: readonly SandboxMode[] = ['workspace-write']

/** Which optional argument groups the registered schema advertises. */
interface AdvertisedArgs {
  escalation: boolean
  background: boolean
}

/** The structured abort thrown when the caller cancels the call. */
function toolAborted(): HarnessError {
  const error = new HarnessError('tool call aborted', TOOL_ABORTED)
  error.name = 'AbortError'
  return error
}

function rejectUnadvertisedArgs(
  args: { sandbox_permissions?: string; justification?: string; run_in_background?: boolean },
  advertised: AdvertisedArgs,
): void {
  if (!advertised.escalation && (args.sandbox_permissions !== undefined || (args.justification ?? '').trim() !== '')) {
    throw new ToolArgsError(['sandbox_permissions and justification are not available in this composition'])
  }
  if (!advertised.background && args.run_in_background === true) {
    throw new ToolArgsError(['run_in_background is disabled for this deployment (enableRunInBackground: false)'])
  }
}

function validatePwshArgs(args: PwshPoolToolArgs, advertised: AdvertisedArgs): void {
  if (args.command.trim().length === 0) {
    throw new ToolArgsError(['invalid command: expected a non-empty string'])
  }
  if (args.description?.trim().length === 0) {
    throw new ToolArgsError(['invalid description: expected a non-empty string'])
  }
  if (args.timeoutMs !== undefined && (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0)) {
    throw new ToolArgsError([`invalid timeoutMs: expected a positive number, got ${JSON.stringify(args.timeoutMs)}`])
  }
  if (args.stateful !== undefined && typeof args.stateful !== 'boolean') {
    throw new ToolArgsError([`invalid stateful: expected a boolean, got ${JSON.stringify(args.stateful)}`])
  }
  if (args.fresh !== undefined && typeof args.fresh !== 'boolean') {
    throw new ToolArgsError([`invalid fresh: expected a boolean, got ${JSON.stringify(args.fresh)}`])
  }
  rejectUnadvertisedArgs(args, advertised)
  validateEscalationArgs(args.sandbox_permissions, args.justification)
}

function pwshPoolDescription(): string {
  return 'Execute a PowerShell command in a pooled, kernel-confined pwsh shell and return its stdout/stderr. '
    + 'By default each call runs as an ordinary command: cwd/env are reset after it and variables, functions and aliases defined in the command do not leak, while the Session reuses its bound terminal for speed; pass `workdir` instead of using `cd`. '
    + 'Set `stateful: true` to keep cwd, environment variables and variables/functions/aliases for later `stateful` calls on the same Session; a later ordinary call does not reuse that terminal. '
    + 'Set `fresh: true` to force a newly claimed spare terminal instead of reusing the bound one (it can be combined with `stateful`). '
    + 'Paths use native Windows form (`C:\\...`); read environment variables with `$env:NAME`. '
    + 'Non-zero exits are reported as `[exit code: N]` markers; investigate failures before moving on. '
    + 'A timeout terminates the command tree and reports `[timed out after Nms]`; a crashed or output-limited shell is reported explicitly with incomplete output. '
    + 'On Windows a force-killed command settles as `[exit code: 1]` without a signal marker — treat it as an interruption, not a command failure. '
    + 'Provide `description` before `command` in the arguments. '
    + 'Before any delete or move, verify that the resolved absolute target path is the intended one; never run it against a computed path you have not checked. '
    + 'Do not assign to automatic variables such as `$HOME`; variable names are case-insensitive, so `$home` is the same read-only variable. '
    + 'Commands run under a file sandbox; a blocked file operation is reported as `[sandbox: file access denied under <mode> mode]`, a policy denial: do not retry another way. '
    + 'This pooled backend executes only `read-only` and `workspace-write`; a request that resolves to `danger-full-access` is rejected. '
    + 'From read-only, the only supported escalation is `workspace-write` (requires `justification` and user approval). '
    + 'Under the Windows sandbox, read-only pwsh runs in PowerShell ConstrainedLanguage mode, while workspace-write stays in FullLanguage unless host policy says otherwise. '
    + 'In read-only, prefer cmdlets and core types (`[string]`, `[datetime]`, `[regex]`, `[guid]`); .NET static calls (`[System.IO.*]::`, `[math]::`), `Add-Type`, COM objects, and reflection fail with "only core types" errors. '
    + '`-f` formatting, property access, and core cmdlets work. '
    + 'In both confined modes, programs cannot open named pipes, so a command that captures another program\'s output through piped stdio (Node.js `child_process.spawn`/`exec` with the default `stdio: \'pipe\'`) fails with EPERM, while `stdio: \'inherit\'` and `stdio: \'ignore\'` spawns work and PowerShell\'s own pipelines are unaffected. '
    + 'That EPERM is the documented boundary: do not retry the command another way — escalate the exact command once or restructure it to avoid capturing output.'
}

/** Resolve a relative per-call override against the Session's current directory. */
function resolveWorkdir(modelWorkdir: string | undefined, sessionCwd: string): string {
  if (modelWorkdir === undefined) return sessionCwd
  if (!isAbsolute(modelWorkdir)) return resolvePath(sessionCwd, modelWorkdir)
  return modelWorkdir
}

/** PowerShell single-quoted literal. */
function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

/**
 * The pool creates each shell in `workspaceRoot` and accepts no per-command
 * cwd, so a different `workdir` is applied inside the command text itself:
 * in `reset` mode the pool restores the location after the command, in
 * `subshell` mode the prefix runs only inside the one-shot child pwsh, and the
 * read-only one-shot runs in a fresh process. The prefix is part of what
 * actually executed and therefore part of the attributed command.
 */
function commandInWorkdir(command: string, workdir: string, workspaceRoot: string): string {
  const resolvedWorkdir = resolvePath(workdir)
  const resolvedRoot = resolvePath(workspaceRoot)
  const same = process.platform === 'win32'
    ? resolvedWorkdir.toLowerCase() === resolvedRoot.toLowerCase()
    : resolvedWorkdir === resolvedRoot
  if (same) return command
  return `Set-Location -LiteralPath ${psQuote(resolvedWorkdir)}; ${command}`
}

/**
 * Adapt the pool's attribution record into the canonical foreground result.
 * Pure; no I/O.
 * @param record - the exact record returned by `ShellPool.execute`.
 * @param cwd - the effective working directory for this call.
 * @param timeoutMs - the effective deadline the call used.
 * @returns the canonical result value carrying the same `record` object.
 */
export function adaptCommandRecord(record: CommandRecord, cwd: string, timeoutMs: number): PwshPoolForegroundResult {
  return {
    cwd,
    kind: 'foreground',
    exitCode: record.exitCode,
    signal: null,
    timedOut: record.timedOut,
    aborted: record.aborted,
    timeoutMs,
    stdout: { text: record.stdout, truncated: false },
    stderr: { text: record.stderr, truncated: false },
    sandbox: {
      mode: record.sandbox.mode,
      denied: record.sandbox.denied,
      enforcement: record.sandbox.enforcement,
      runnerFailed: record.sandbox.runnerFailed,
    },
    commandRecord: record,
  }
}

/**
 * The session-log attribution hook. `output.presentationMeta` is invoked by the
 * tool pipeline with the validated canonical value; its return value becomes
 * `tool/result.meta` in the Session log, next to the rendered
 * `tool/result.message.content` derived from the same value. This keeps the
 * model-visible text and the attributed `CommandRecord` in one durable event.
 * @param _args - validated tool arguments (unused; the record carries the facts).
 * @param value - the canonical foreground result.
 * @returns the replayable attribution payload persisted on `tool/result`.
 */
export function projectPwshPoolResultForSessionLog(
  _args: unknown,
  value: PwshPoolForegroundResult,
): { cwd: string; commandRecord: CommandRecord } {
  return { cwd: value.cwd, commandRecord: value.commandRecord }
}

function pwshPoolTool(ctx: RuntimeContext, config: ResolvedToolConfig): ToolDefinition {
  const tool = defineTool({
    name: 'pwsh',
    description: pwshPoolDescription(),
    parameters: {
      description: {
        type: 'string',
        description: 'Clear, concise description of what this command does in active voice, '
          + '5-10 words (shown in the UI). Examples: "ls" → "List files in current directory"; '
          + '"git status" → "Show working tree status"; "Get-Process" → "List running processes".',
      },
      command: { type: 'string', required: true, description: 'The PowerShell command to execute.' },
      timeoutMs: {
        type: 'number',
        description: 'Timeout in milliseconds. Defaults to the configured pooled default; on expiry the command tree is terminated and the result carries any captured output plus a timeout marker.',
      },
      workdir: { type: 'string', description: 'Working directory for this command. Defaults to the session workspace; a relative path is resolved against it.' },
      stateful: {
        type: 'boolean',
        description: 'Keep shell state (working directory, environment variables, variables/functions/aliases) after this command and reuse the Session-bound terminal for later stateful calls. Ordinary calls reset and never reuse a stateful terminal.',
      },
      fresh: {
        type: 'boolean',
        description: 'Force a newly claimed spare terminal instead of reusing the Session-bound terminal. With the default bound cap this replaces an idle bound terminal.',
      },
      ...ESCALATION_SCHEMA_FIELDS.command,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true, const: 'foreground' },
          cwd: { type: 'string', required: true },
          exitCode: { required: true, oneOf: [{ type: 'integer' }, { type: 'null' }] },
          signal: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
          timedOut: { type: 'boolean', required: true },
          aborted: { type: 'boolean', required: true },
          timeoutMs: { type: 'number', required: true },
          stdout: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              text: { type: 'string', required: true },
              truncated: { type: 'boolean', required: true },
              spillPath: { type: 'string' },
            },
          },
          stderr: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              text: { type: 'string', required: true },
              truncated: { type: 'boolean', required: true },
              spillPath: { type: 'string' },
            },
          },
          sandbox: {
            type: 'object',
            additionalProperties: false,
            properties: {
              mode: { type: 'string', required: true },
              denied: { type: 'boolean', required: true },
              enforcement: { type: 'string' },
              runnerFailed: { type: 'boolean' },
            },
          },
          commandRecord: { type: 'object', additionalProperties: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        // Pool-only outcomes (crash, output limit) live on the attribution
        // record; the foreground wire shape stays aligned with tool-pwsh and
        // carries no such booleans. Merge them in for the renderer only.
        text: renderPwshPoolResult(
          {
            ...value,
            crashed: value.commandRecord.crashed,
            outputLimitExceeded: value.commandRecord.outputLimitExceeded,
          } as RenderablePwshPoolResult,
          value.sandbox?.mode === 'read-only' ? ESCALATABLE_MODES : [],
        ),
      }],
      presentationMeta: (_args, value) => projectPwshPoolResultForSessionLog(_args, value as PwshPoolForegroundResult),
    },
    async execute(args: PwshPoolToolArgs, exec: ToolRunContext) {
      validatePwshArgs(args, { escalation: true, background: false })
      const agent = exec.agent
      if (agent === undefined) {
        throw new ToolContextUnavailableError('pwsh (pooled): a calling Session is required to attribute pooled commands')
      }
      const session = agent.session
      // Resolve the calling Session's policy, including an enclosing execution's escalation.
      const standingPolicy = ctx.sandboxPolicy.resolve({
        session,
        ...exec.parent === undefined ? {} : { parent: exec.parent.token },
      })
      let approvedMode: SandboxMode | undefined
      if (args.sandbox_permissions !== undefined && args.justification !== undefined) {
        if (args.sandbox_permissions === 'danger-full-access') {
          throw new ToolArgsError(['the pooled pwsh backend cannot execute danger-full-access; request workspace-write or use a composition with the unrestricted shell tool'])
        }
        const approval = ctx.get('approval') as ApprovalService | undefined
        approvedMode = await approveEscalation(
          {
            requestedMode: args.sandbox_permissions,
            justification: args.justification,
            effectiveMode: standingPolicy.mode,
            subject: 'command',
          },
          {
            approver: approval,
            agent,
            callId: exec.callId,
            toolName: 'pwsh',
            signal: exec.signal,
          },
        )
      }
      const mode: SandboxMode = approvedMode ?? standingPolicy.mode
      if (mode !== 'read-only' && mode !== 'workspace-write') {
        throw new ToolArgsError([`the pooled pwsh backend supports only read-only and workspace-write modes; the resolved mode for this Session is ${mode}. Use a composition with the unrestricted shell tool for danger-full-access`])
      }
      const workingDirectory = ctx.get('workingDirectory') as WorkingDirectoryService | undefined
      const cwd = workingDirectory === undefined ? undefined : await workingDirectory.ensure(agent, exec.signal)
      const sessionCwd = cwd ?? standingPolicy.workspaceRoot
      const workdir = resolveWorkdir(args.workdir, sessionCwd)
      const timeoutMs = args.timeoutMs ?? config.timeoutMs
      const command = commandInWorkdir(args.command, workdir, standingPolicy.workspaceRoot)
      const request: CommandRequest = {
        sessionId: String(session.id),
        workspaceRoot: standingPolicy.workspaceRoot,
        mode: mode as PoolSandboxMode,
        command,
        routing: 'stateless',
        ...args.stateful === true ? { stateful: true } : {},
        ...args.fresh === true ? { fresh: true } : {},
        timeoutMs,
        signal: exec.signal,
      }
      // The pool core awaits its onCommand attribution hook before this resolves.
      const record = await ctx.shellPool.execute(request)
      if (record.aborted) throw toolAborted()
      return adaptCommandRecord(record, workdir, timeoutMs)
    },
    presentCall: (args: PwshPoolToolArgs): TerminalCallView | GenericCallView => ({
      card: 'terminal',
      title: args.command,
      ...args.description !== undefined ? { description: args.description } : {},
      ...args.workdir !== undefined ? { cwd: args.workdir } : {},
    }),
    presentResult: (args: PwshPoolToolArgs, result: ToolResult): ToolResultView | undefined => {
      void args
      const block = result.content.length === 1 ? result.content[0] : undefined
      if (block === undefined || block.type !== 'text') return undefined
      const raw = block.text
      // Errors have no terminal exit status.
      if (result.isError) {
        return { card: 'generic', content: [{ type: 'text', text: `\`\`\`console\n${raw.replace(/\n+$/, '')}\n\`\`\`` }] }
      }
      // parseExitStatus defaults to exit 0 when neither terminal marker is last.
      // Pool-only outcomes (crash, output limit) have no numeric exit code, so
      // they keep the raw body without an exit pill.
      const hasTerminalStatus = /\n\[(?:exit code: \d+|killed by signal: [^\]\n]+)\]$/.test(raw)
      if (!hasTerminalStatus) return { card: 'terminal', output: raw }
      const { body, ...exit } = parseExitStatus(raw)
      return { card: 'terminal', output: body, ...exit }
    },
  })
  // Keep the model's required fields separate from the schema defineTool uses for execution and replay.
  return { ...tool, parameters: { ...tool.parameters, required: ['description', 'command'] } }
}

/**
 * Register the pooled `pwsh` tool and the optional Session lifecycle listeners
 * on this plugin's fiber.
 * @param ctx - host services (`tools`, `shellPool`, `sandboxPolicy` injected).
 * @param config - raw or schema-validated plugin config.
 */
export function apply(ctx: RuntimeContext, config: Config = {}): void {
  const resolved = resolveToolConfig(config)
  const warn = (message: string): void => {
    try { ctx.logger?.warn(message) } catch { /* logging must not break the lifecycle listeners */ }
  }
  attachPoolLifecycle(ctx, {
    prewarmOnSessionCreated: resolved.prewarmOnSessionCreated,
    deactivateOnSessionDisposed: resolved.deactivateOnSessionDisposed,
    warn,
  })
  ctx.tools.register(pwshPoolTool(ctx, resolved))
}
