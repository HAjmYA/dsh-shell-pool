/**
 * Unit and real-pool acceptance tests for `@local/dsh-tool-pwsh-pool`.
 *
 * Run from the DSH checkout root so tsx resolves the workspace packages:
 *   & 'C:\Program Files\nodejs\node.exe' --import tsx/esm `
 *     '..\packages\dsh-tool-pwsh-pool\tool.spec.ts'
 *
 * Sections 0-5 use a fake Cordis ctx and a fake ShellPool. Section 6 uses the
 * real ShellPool with a real pwsh shell in a temp workspace under
 * `packages/dsh-tool-pwsh-pool/.tmp-test-*` and removes it at the end.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as plugin from './index.ts'
import { apply, Config, resolveToolConfig } from './index.ts'
import { renderPwshPoolResult } from './render.ts'
import { ShellPool } from '../dsh-shell-pool/core.ts'
import type { CommandRecord, CommandRequest, PoolKey } from '../dsh-shell-pool/core.ts'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const DSH_ROOT = fileURLToPath(new URL('../../deepseek-harness', import.meta.url))
const PWSH = existsSync('C:\\Program Files\\PowerShell\\7\\pwsh.exe') ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' : 'pwsh'
const WS = 'C:\\dsh_pool_tool_ws'
const results: string[] = []

function record(line: string): void {
  results.push(line)
  console.log(line)
}
function section(title: string): void {
  record(`--- ${title} ---`)
}
function ok(name: string, pass: boolean, detail: string): void {
  record(`${pass ? 'PASS' : 'FAIL'} | ${name} | ${detail}`)
}
const msg = (error: unknown): string => error instanceof Error ? error.message : String(error)
const code = (error: unknown): string => (error !== null && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : '')
const json = (value: unknown): string => JSON.stringify(value)
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
async function failure(promise: Promise<unknown>): Promise<{ error?: unknown }> {
  try {
    await promise
    return {}
  } catch (error) {
    return { error }
  }
}
function syncFailure(fn: () => unknown): { error?: unknown } {
  try {
    fn()
    return {}
  } catch (error) {
    return { error }
  }
}

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface ApprovalRequest {
  agent: unknown
  toolName: string
  callId: unknown
  reason: string
  displayReason?: unknown
  signal?: AbortSignal
}

interface HostOptions {
  policy?: { mode: 'read-only' | 'workspace-write' | 'danger-full-access'; workspaceRoot: string }
  policyError?: Error
  record?: Partial<CommandRecord>
  poolError?: Error
  approvalOutcome?: 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
  approvalMissing?: boolean
  cwd?: string
  workingDirectory?: boolean
  activateError?: Error
  deactivateError?: Error
}

function makeRecord(overrides: Partial<CommandRecord> = {}): CommandRecord {
  return {
    commandId: 'cmd-1',
    sessionId: 'session-1',
    workspaceRoot: WS,
    mode: 'workspace-write',
    routing: 'pool',
    isolation: 'reset',
    command: 'Write-Output hi',
    stdout: 'hi\r\n',
    stderr: '',
    exitCode: 0,
    completed: true,
    timedOut: false,
    aborted: false,
    crashed: false,
    outputLimitExceeded: false,
    sandbox: { mode: 'workspace-write', enforcement: 'partial', denied: false, runnerFailed: false },
    pid: 4242,
    shellId: 'shell4242',
    queuedMs: 0,
    startedAt: 1000,
    endedAt: 1005,
    elapsedMs: 5,
    stateful: false,
    stateReset: false,
    crashExitCode: null,
    error: null,
    ...overrides,
  }
}

function createHost(options: HostOptions = {}) {
  const registered: Array<Record<string, any>> = []
  const poolCalls: CommandRequest[] = []
  const policyCalls: unknown[] = []
  const approvalRequests: ApprovalRequest[] = []
  const activated: PoolKey[] = []
  const deactivated: Array<{ sessionId: string; reason?: string }> = []
  const warnings: string[] = []
  const ensured: unknown[] = []
  const listeners = new Map<string, Set<(session: { id: string }) => void>>()
  let lastRecord: CommandRecord | undefined
  const policy = options.policy ?? { mode: 'workspace-write' as const, workspaceRoot: WS }
  const approval = options.approvalMissing === true
    ? undefined
    : {
        async request(request: ApprovalRequest) {
          approvalRequests.push(request)
          return options.approvalOutcome ?? 'allowed-once'
        },
      }
  const workingDirectory = options.workingDirectory === false
    ? undefined
    : {
        async ensure(agent: unknown) {
          ensured.push(agent)
          return options.cwd ?? WS
        },
      }
  const ctx: Record<string, any> = {
    tools: {
      register(definition: Record<string, any>) {
        registered.push(definition)
        return () => {
          const index = registered.indexOf(definition)
          if (index >= 0) registered.splice(index, 1)
        }
      },
    },
    shellPool: {
      async execute(request: CommandRequest) {
        poolCalls.push(request)
        if (options.poolError !== undefined) throw options.poolError
        lastRecord = makeRecord({
          ...options.record,
          sessionId: request.sessionId,
          workspaceRoot: request.workspaceRoot,
          mode: request.mode,
          command: request.command,
          // A real pool reports the mode it actually ran under; derive the
          // sandbox facts from the request unless a test overrides them.
          sandbox: {
            mode: request.mode,
            enforcement: 'partial',
            denied: false,
            runnerFailed: false,
            ...(options.record?.sandbox ?? {}),
          },
        })
        return lastRecord
      },
      async activate(key: PoolKey) {
        activated.push(key)
        if (options.activateError !== undefined) throw options.activateError
      },
      async deactivateSession(sessionId: string, reason?: string) {
        deactivated.push(reason === undefined ? { sessionId } : { sessionId, reason })
        if (options.deactivateError !== undefined) throw options.deactivateError
      },
    },
    sandboxPolicy: {
      resolve(request: unknown) {
        policyCalls.push(request)
        if (options.policyError !== undefined) throw options.policyError
        return policy
      },
    },
    get(name: string) {
      if (name === 'approval') return approval
      if (name === 'workingDirectory') return workingDirectory
      return undefined
    },
    on(event: string, listener: (session: { id: string }) => void) {
      let set = listeners.get(event)
      if (set === undefined) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(listener)
      return () => { set?.delete(listener) }
    },
    logger: { warn(message: string) { warnings.push(message) } },
  }
  return {
    ctx,
    registered,
    poolCalls,
    policyCalls,
    approvalRequests,
    activated,
    deactivated,
    warnings,
    listeners,
    ensured,
    get lastRecord(): CommandRecord | undefined { return lastRecord },
    emit(event: string, session: { id: string }): void {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(session)
    },
  }
}

function makeExec(overrides: Record<string, unknown> = {}) {
  const controller = new AbortController()
  const session = { id: 'session-1', header: { cwd: WS }, seq: 0 }
  const agent = { id: 'agent-1', session }
  return {
    controller,
    session,
    agent,
    exec: {
      callId: 'call-1',
      rootCallId: 'call-1',
      name: 'pwsh',
      arguments: {},
      agent,
      signal: controller.signal,
      token: Symbol('exec-token'),
      deferContext() {},
      concludeTurn() {},
      ...overrides,
    } as Record<string, any>,
  }
}

function applyTool(host: ReturnType<typeof createHost>, config: Record<string, unknown> = {}): Record<string, any> {
  apply(host.ctx as never, config as never)
  const tool = host.registered[0]
  if (tool === undefined) throw new Error('tool was not registered')
  return tool
}

async function runTool(tool: Record<string, any>, args: unknown, exec: Record<string, any>): Promise<{ value?: any; error?: unknown }> {
  try {
    return { value: await tool.execute(args, exec) }
  } catch (error) {
    return { error }
  }
}

// ---------------------------------------------------------------------------
// 0. Manifest, function-plugin form, Config, schema
// ---------------------------------------------------------------------------
async function staticTests(): Promise<void> {
  section('0. manifest + function-plugin form + Config + schema')
  ok('module exports function-plugin members and no default export',
    plugin.name === 'tool-pwsh-pool' && Array.isArray(plugin.inject) && typeof plugin.apply === 'function'
      && typeof plugin.Config === 'function' && !('default' in plugin),
    `name=${String(plugin.name)} exports=${Object.keys(plugin).join(',')}`)
  ok('inject names the host services', json(plugin.inject) === json(['tools', 'shellPool', 'sandboxPolicy']), json(plugin.inject))

  const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8')
  ok('index.ts has named exports only (no default export)', /export function apply\(/.test(source) && /export const Config/.test(source)
    && /export const inject/.test(source) && /export const name/.test(source) && !/export default/.test(source), 'apply/inject/Config/name, no default')

  const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
    name?: string; private?: boolean; type?: string; exports?: Record<string, string>; files?: string[]; dsh?: { bundle?: { patch?: string } }
  }
  ok('package manifest is bundle-ready', pkg.name === '@local/dsh-tool-pwsh-pool' && pkg.private === true && pkg.type === 'module'
    && pkg.dsh?.bundle?.patch === './cordis.patch.yml' && pkg.exports?.['.'] === './index.ts'
    && ['index.ts', 'render.ts', 'lifecycle.ts', 'cordis.patch.yml', 'tool.spec.ts', 'VERIFICATION.md', 'package.json'].every((file) => pkg.files?.includes(file) === true),
  json({ name: pkg.name, private: pkg.private, type: pkg.type, patch: pkg.dsh?.bundle?.patch, main: pkg.exports?.['.'] }))

  const patch = readFileSync(new URL('./cordis.patch.yml', import.meta.url), 'utf8')
  // The bundle is intentionally a no-op global patch: standard keeps the
  // upstream tool-pwsh, and the daily preset mounts @local/dsh-tool-pwsh-pool
  // in its own plugins list. Installing the bundle only makes the package
  // resolvable; it must not disable tool-pwsh or insert tool-pwsh-pool globally.
  const patchData = JSON.parse(patch.split(/\r?\n/).filter((line) => !line.trim().startsWith('#')).join('\n').trim()) as unknown
  ok('bundle patch is a no-op (does not disable tool-pwsh or insert the pooled tool globally; preset mounts it)',
    Array.isArray(patchData) && patchData.length === 0
    && !/- id: tool-pwsh\n\s+disabled: true/.test(patch) && !/- insert:/.test(patch) && !/id: tool-pwsh-pool/.test(patch),
    `patch=${JSON.stringify(patchData)}`)

  const defaults = Config({})
  ok('Config defaults: foreground-only, timeout 30000, no prewarm, reclaim on dispose',
    defaults.enableRunInBackground === false && defaults.timeoutMs === 30_000
      && defaults.prewarmOnSessionCreated === false && defaults.deactivateOnSessionDisposed === true,
    json(defaults))
  const badTimeout = syncFailure(() => Config({ timeoutMs: 5 }))
  ok('Config rejects timeoutMs below 10', badTimeout.error !== undefined, `threw=${msg(badTimeout.error)}`)
  const badFraction = syncFailure(() => Config({ timeoutMs: 10.5 }))
  ok('Config rejects non-integer timeoutMs', badFraction.error !== undefined, `threw=${msg(badFraction.error)}`)
  const badBackground = syncFailure(() => resolveToolConfig({ enableRunInBackground: true }))
  ok('resolveToolConfig rejects enableRunInBackground: true', badBackground.error instanceof RangeError, `threw=${msg(badBackground.error)}`)
  ok('resolveToolConfig applies defaults', json(resolveToolConfig({})) === json({ enableRunInBackground: false, timeoutMs: 30_000, prewarmOnSessionCreated: false, deactivateOnSessionDisposed: true }),
    json(resolveToolConfig({})))

  const host = createHost()
  const tool = applyTool(host)
  const schemaShape = tool.parameters as { required?: string[]; properties?: Record<string, any>; additionalProperties?: boolean }
  ok('apply registers exactly one pwsh tool', host.registered.length === 1 && tool.name === 'pwsh', `registered=${host.registered.length} name=${String(tool.name)}`)
  ok('parameters align with tool-pwsh and advertise no run_in_background',
    tool.parameters.required !== undefined && tool.parameters.required.length === 2 && tool.parameters.required[0] === 'description' && tool.parameters.required[1] === 'command'
      && json(Object.keys(schemaShape.properties ?? {})) === json(['description', 'command', 'timeoutMs', 'workdir', 'stateful', 'fresh', 'sandbox_permissions', 'justification'])
      && !('run_in_background' in (schemaShape.properties ?? {})),
  json({ required: tool.parameters.required, keys: Object.keys(schemaShape.properties ?? {}) }))
  ok('sandbox_permissions enum matches the shared escalation schema',
    json(schemaShape.properties?.sandbox_permissions?.enum) === json(['workspace-write', 'danger-full-access']),
    json(schemaShape.properties?.sandbox_permissions?.enum))
  ok('command is required inside the execution schema', schemaShape.properties?.command?.required === undefined
    && schemaShape.properties?.command?.type === 'string' && tool.parameters.required.includes('command')
    && Array.isArray(tool.parameters.required), 'command type=string and listed in required')
  const output = tool.output as { schema?: any; render?: unknown; presentationMeta?: unknown }
  const outProps = output.schema?.properties ?? {}
  ok('output schema is the foreground wire shape plus commandRecord',
    output.schema?.type === 'object' && output.schema?.additionalProperties === false
      && json(Object.keys(outProps)) === json(['kind', 'cwd', 'exitCode', 'signal', 'timedOut', 'aborted', 'timeoutMs', 'stdout', 'stderr', 'sandbox', 'commandRecord'])
      && json(outProps.kind) === json({ type: 'string', const: 'foreground' })
      && json(output.schema?.required) === json(['kind', 'cwd', 'exitCode', 'signal', 'timedOut', 'aborted', 'timeoutMs', 'stdout', 'stderr'])
      && json(outProps.commandRecord) === json({ type: 'object', additionalProperties: true })
      && json(outProps.sandbox?.required) === json(['mode', 'denied'])
      && json(Object.keys(outProps.stdout?.properties ?? {})) === json(['text', 'truncated', 'spillPath'])
      && json(Object.keys(outProps.stderr?.properties ?? {})) === json(['text', 'truncated', 'spillPath'])
      && typeof output.render === 'function' && typeof output.presentationMeta === 'function',
  json({ keys: Object.keys(outProps), required: output.schema?.required }))
  ok('presentation hooks exist; definition stays exclusive (no isConcurrencySafe)',
    typeof tool.presentCall === 'function' && typeof tool.presentResult === 'function' && tool.isConcurrencySafe === undefined,
    `presentCall=${typeof tool.presentCall} presentResult=${typeof tool.presentResult} isConcurrencySafe=${typeof tool.isConcurrencySafe}`)
}

// ---------------------------------------------------------------------------
// 1. execute -> ShellPool.execute adaptation
// ---------------------------------------------------------------------------
async function executeTests(): Promise<void> {
  section('1. execute -> ShellPool.execute -> foreground result')
  const host = createHost()
  const tool = applyTool(host)
  const { exec } = makeExec()
  const args = { description: 'Print hi', command: 'Write-Output hi' }
  const { value, error } = await runTool(tool, args, exec)
  const request = host.poolCalls[0]
  ok('execute calls the pool once', error === undefined && host.poolCalls.length === 1 && value !== undefined, `error=${msg(error)} calls=${host.poolCalls.length}`)
  ok('pool request: session key, routing stateless, default timeout, same signal',
    request !== undefined && json(request) === json({
      sessionId: 'session-1', workspaceRoot: WS, mode: 'workspace-write', command: 'Write-Output hi',
      routing: 'stateless', timeoutMs: 30_000, signal: exec.signal,
    }) && request.signal === exec.signal,
  request === undefined ? 'no request' : json({ ...request, signal: 'AbortSignal' }))
  ok('policy resolved for the calling session without parent when none',
    host.policyCalls.length === 1 && (host.policyCalls[0] as { session?: unknown }).session === exec.agent.session
      && !('parent' in (host.policyCalls[0] as object)),
  json(host.policyCalls.map((call) => Object.keys(call as object))))
  ok('result adapts the record fields',
    value.cwd === WS && value.kind === 'foreground' && value.exitCode === 0 && value.signal === null
      && value.timedOut === false && value.aborted === false && value.timeoutMs === 30_000
      && json(value.stdout) === json({ text: 'hi\r\n', truncated: false })
      && json(value.stderr) === json({ text: '', truncated: false })
      && json(value.sandbox) === json({ mode: 'workspace-write', denied: false, enforcement: 'partial', runnerFailed: false }),
  json({ ...value, commandRecord: value?.commandRecord?.commandId }))
  ok('result carries the exact CommandRecord object returned by the pool', value.commandRecord === host.lastRecord,
    `identity=${value.commandRecord === host.lastRecord} commandId=${String(value.commandRecord?.commandId)}`)
  const schemaViolations = validateJsonSchemaValue((tool.output as any).schema, value, 'value')
  ok('execute: adapted result passes the declared output.schema validation', schemaViolations.length === 0, json(schemaViolations))
  const incompleteViolations = validateJsonSchemaValue((tool.output as any).schema, { cwd: WS, kind: 'foreground' }, 'value')
  ok('negative control: an incomplete foreground value is rejected by output.schema', incompleteViolations.length > 0, json(incompleteViolations.slice(0, 3)))
  ok('output.render uses render.ts on the adapted result', json(outputText(tool, args, value)) === json([{ type: 'text', text: 'hi\r\n' }]),
    json(outputText(tool, args, value)))
  const meta = (tool.output as any).presentationMeta(args, value)
  ok('presentationMeta projects {cwd, commandRecord} for tool/result.meta',
    meta.cwd === WS && meta.commandRecord === host.lastRecord && json(Object.keys(meta)) === json(['cwd', 'commandRecord']),
    `keys=${Object.keys(meta).join(',')} identity=${meta.commandRecord === host.lastRecord}`)
  const metaRoundTrip = JSON.parse(JSON.stringify(meta)) as { cwd?: string; commandRecord?: Record<string, unknown> }
  ok('presentationMeta is lossless JSON and carries the complete CommandRecord',
    json(metaRoundTrip) === json(meta) && json(Object.keys(metaRoundTrip.commandRecord ?? {})) === json(Object.keys(host.lastRecord ?? {}))
      && metaRoundTrip.commandRecord?.commandId === 'cmd-1' && metaRoundTrip.commandRecord?.stdout === 'hi\r\n',
    `keys=${Object.keys(metaRoundTrip.commandRecord ?? {}).length} roundedTripEqual=${json(metaRoundTrip) === json(meta)}`)

  // Explicit timeoutMs and parent execution token.
  const parentToken = Symbol('parent-token')
  const second = makeExec({ parent: { token: parentToken, host: undefined } })
  const withTimeout = await runTool(tool, { description: 'Timed', command: 'Write-Output hi', timeoutMs: 1234 }, second.exec)
  ok('explicit timeoutMs overrides the configured default and value.timeoutMs reports it',
    withTimeout.error === undefined && host.poolCalls[1]?.timeoutMs === 1234 && withTimeout.value.timeoutMs === 1234,
    `request=${String(host.poolCalls[1]?.timeoutMs)} value=${String(withTimeout.value?.timeoutMs)}`)
  const parentCall = host.policyCalls[1] as { session?: unknown; parent?: unknown }
  ok('enclosing execution token is forwarded to sandboxPolicy.resolve', parentCall.parent === parentToken && parentCall.session === second.exec.agent.session,
    `parentIdentity=${parentCall.parent === parentToken}`)

  // stateful / fresh declarations are optional and forwarded only when true.
  const flagsHost = createHost()
  const flagsTool = applyTool(flagsHost)
  const flagsRun = await runTool(flagsTool, { description: 'Stateful fresh', command: 'Write-Output hi', stateful: true, fresh: true }, makeExec().exec)
  const flagsRequest = flagsHost.poolCalls[0]
  ok('stateful/fresh:true are forwarded as request flags (routing stays stateless); omitted flags are absent from the default request',
    flagsRun.error === undefined && flagsRequest !== undefined && flagsRequest.stateful === true && flagsRequest.fresh === true && flagsRequest.routing === 'stateless'
      && !('stateful' in (request as object)) && !('fresh' in (request as object)),
  flagsRequest === undefined ? 'no request' : json({ ...flagsRequest, signal: 'AbortSignal' }))
  const statefulOnlyRun = await runTool(flagsTool, { description: 'Stateful only', command: 'Write-Output hi', stateful: true }, makeExec().exec)
  const statefulOnlyRequest = flagsHost.poolCalls[1]
  ok('stateful:true alone is forwarded without fresh', statefulOnlyRun.error === undefined && statefulOnlyRequest?.stateful === true && !('fresh' in (statefulOnlyRequest as object)),
    statefulOnlyRequest === undefined ? 'no request' : json({ ...statefulOnlyRequest, signal: 'AbortSignal' }))

  // Configured default timeout.
  const configuredHost = createHost()
  const configuredTool = applyTool(configuredHost, { timeoutMs: 5000 })
  const configured = await runTool(configuredTool, { description: 'Configured', command: 'Write-Output hi' }, makeExec().exec)
  ok('configured timeoutMs becomes the effective deadline', configuredHost.poolCalls[0]?.timeoutMs === 5000 && configured.value.timeoutMs === 5000,
    `request=${String(configuredHost.poolCalls[0]?.timeoutMs)} value=${String(configured.value?.timeoutMs)}`)

  // Pool rejects (setup/confinement failure) and the tool propagates it.
  const setupError = new Error('AclSandbox writable dir does not exist or is not a directory: C:\\missing')
  const failingHost = createHost({ poolError: setupError })
  const failingTool = applyTool(failingHost)
  const failed = await runTool(failingTool, { description: 'Fails', command: 'Write-Output x' }, makeExec().exec)
  ok('pool execute rejection propagates unchanged', failed.error === setupError && failed.value === undefined, `same=${failed.error === setupError} message=${msg(failed.error)}`)

  // Aborted command: structured abort after the pool settled and logged its record.
  const abortHost = createHost({ record: { aborted: true, completed: false, exitCode: null, timedOut: false, error: 'command aborted' } })
  const abortTool = applyTool(abortHost)
  const aborted = await runTool(abortTool, { description: 'Abort', command: 'Write-Output hi' }, makeExec().exec)
  ok('record.aborted throws the structured TOOL_ABORTED error', aborted.error instanceof Error && aborted.error.name === 'AbortError'
    && code(aborted.error) === 'ABORTED' && abortHost.poolCalls.length === 1,
  `name=${aborted.error instanceof Error ? aborted.error.name : ''} code=${code(aborted.error)} calls=${abortHost.poolCalls.length}`)

  // Agentless call.
  const agentlessHost = createHost()
  const agentlessTool = applyTool(agentlessHost)
  const agentless = await runTool(agentlessTool, { description: 'No agent', command: 'Write-Output hi' }, makeExec({ agent: undefined }).exec)
  ok('agentless call is rejected before the pool', agentless.error instanceof Error && /calling Session is required/.test(msg(agentless.error))
    && code(agentless.error) === 'TOOL_CONTEXT_UNAVAILABLE' && agentlessHost.poolCalls.length === 0,
  `code=${code(agentless.error)} message=${msg(agentless.error)}`)
}

function outputText(tool: Record<string, any>, args: unknown, value: unknown): unknown {
  return (tool.output as any).render(args, value)
}

// ---------------------------------------------------------------------------
// 2. Rendering and presentation
// ---------------------------------------------------------------------------
async function renderTests(): Promise<void> {
  section('2. render + presentResult/presentCall')
  const cases: Array<{ name: string; record: Partial<CommandRecord>; timeoutMs?: number; expectedIncludes: string; expectedExcludes?: string; expectedExit?: number; expectedSignal?: string }> = [
    {
      name: 'workspace-write denial has marker without escalation hint',
      record: { exitCode: 1, completed: true, stderr: "Set-Content: Access to the path 'C:\\Windows\\Temp\\x.txt' is denied.\r\n", sandbox: { mode: 'workspace-write', enforcement: 'partial', denied: true, runnerFailed: false } },
      expectedIncludes: '[sandbox: file access denied under workspace-write mode]\n[exit code: 1]',
      expectedExcludes: 'escalation available',
      expectedExit: 1,
    },
    {
      name: 'read-only denial adds the escalation hint',
      record: { mode: 'read-only', exitCode: 1, stderr: 'Set-Content: Access to the path ... is denied.\r\n', sandbox: { mode: 'read-only', enforcement: 'partial', denied: true, runnerFailed: false } },
      expectedIncludes: '[sandbox: file access denied under read-only mode]\n[sandbox: escalation available — retry this exact command once with sandbox_permissions',
      expectedExit: 1,
    },
    {
      // Official pwsh-local timeout exit semantics: exitCode 1. The renderer
      // emits both the timeout marker and the final exit-status marker, which
      // presentResult turns into an exit pill.
      name: 'timeout renders its marker and exit code 1',
      record: { exitCode: 1, completed: false, timedOut: true, error: 'command timed out', stdout: 'partial\n' },
      timeoutMs: 900,
      expectedIncludes: '[timed out after 900ms]\n[exit code: 1]',
      expectedExcludes: '[exit code: null]',
      expectedExit: 1,
    },
    {
      name: 'crashed shell renders an explicit marker',
      record: { exitCode: null, completed: false, crashed: true, crashExitCode: 7, error: 'shell exited before sentinel' },
      expectedIncludes: '[shell crashed before completing the command; the captured output is incomplete]',
      expectedExcludes: '[exit code: null]',
    },
    {
      name: 'output limit renders an explicit marker',
      record: { exitCode: null, completed: false, outputLimitExceeded: true, error: 'output limit exceeded' },
      expectedIncludes: '[output limit exceeded; the shell was terminated and the captured output is incomplete]',
      expectedExcludes: '[exit code: null]',
    },
    {
      name: 'routine failure stays a plain exit code',
      record: { exitCode: 3, stderr: 'ordinary failure\r\n', sandbox: { mode: 'workspace-write', enforcement: 'partial', denied: false, runnerFailed: false } },
      expectedIncludes: '[stderr]\nordinary failure\r\n[exit code: 3]',
      expectedExcludes: '[sandbox:',
      expectedExit: 3,
    },
    {
      name: 'runner failure is reported as a sandbox problem',
      record: { exitCode: 127, stderr: 'windows-acl-run: boom\r\n', sandbox: { mode: 'workspace-write', enforcement: 'partial', denied: false, runnerFailed: true } },
      expectedIncludes: '[sandbox: the sandbox runner itself failed under workspace-write mode — the command did not run; this is a sandbox problem, not a command failure]\n[exit code: 127]',
      expectedExcludes: 'file access denied',
      expectedExit: 127,
    },
  ]
  let invalidOutputs = 0
  for (const testCase of cases) {
    const host = createHost({ record: testCase.record })
    const tool = applyTool(host)
    const args: Record<string, unknown> = { description: 'Render', command: 'Write-Output hi' }
    if (testCase.timeoutMs !== undefined) args.timeoutMs = testCase.timeoutMs
    const { value, error } = await runTool(tool, args, makeExec().exec)
    const text = value === undefined ? '' : (outputText(tool, args, value)[0] as { text: string }).text
    const includes = text.includes(testCase.expectedIncludes)
    const excludes = testCase.expectedExcludes === undefined || !text.includes(testCase.expectedExcludes)
    if (value === undefined || validateJsonSchemaValue((tool.output as any).schema, value, 'value').length > 0) invalidOutputs += 1
    ok(`render: ${testCase.name}`, error === undefined && includes && excludes, `text=${json(text)}`)
    if (value === undefined) continue
    const view = tool.presentResult(args, { content: outputText(tool, args, value), isError: false, meta: (tool.output as any).presentationMeta(args, value) })
    if (testCase.expectedExit !== undefined) {
      ok(`presentResult: ${testCase.name} → exit pill ${testCase.expectedExit}`,
        view.card === 'terminal' && view.exitCode === testCase.expectedExit && !view.output?.includes(`[exit code: ${testCase.expectedExit}]`),
      json(view))
    } else {
      ok(`presentResult: ${testCase.name} → no exit pill`, view.card === 'terminal' && view.exitCode === undefined && view.signal === undefined,
        json(view))
    }
    if (testCase.name === 'timeout renders its marker and exit code 1') {
      ok('timeout value reports timedOut + exitCode 1 and full timeoutMs', value.timedOut === true && value.exitCode === 1 && value.timeoutMs === 900,
        json({ timedOut: value.timedOut, exitCode: value.exitCode, timeoutMs: value.timeoutMs }))
    }
  }

  ok('render cases: every adapted value (denied/timeout/crashed/limit/plain) passes output.schema validation', invalidOutputs === 0,
    `invalidOutputs=${invalidOutputs} cases=${cases.length}`)

  // Success with output on both streams, empty output, truncated stream.
  const successHost = createHost({ record: { stdout: 'out\n', stderr: 'warn\n', exitCode: 0 } })
  const successTool = applyTool(successHost)
  const successArgs = { description: 'Streams', command: 'Write-Output hi' }
  const success = (await runTool(successTool, successArgs, makeExec().exec)).value
  ok('render: stdout then marked stderr, no markers on clean exit', (outputText(successTool, successArgs, success)[0] as { text: string }).text === 'out\n[stderr]\nwarn\n',
    json((outputText(successTool, successArgs, success)[0] as { text: string }).text))

  const emptyHost = createHost({ record: { stdout: '', stderr: '', exitCode: 0 } })
  const emptyTool = applyTool(emptyHost)
  const emptyValue = (await runTool(emptyTool, { description: 'Empty', command: 'Write-Output hi' }, makeExec().exec)).value
  ok('render: empty output is (no output)', (outputText(emptyTool, { description: 'Empty', command: 'Write-Output hi' }, emptyValue)[0] as { text: string }).text === '(no output)',
    json((outputText(emptyTool, { description: 'Empty', command: 'Write-Output hi' }, emptyValue)[0] as { text: string }).text))

  const truncatedText = renderPwshPoolResult({
    exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 1000,
    stdout: { text: 'partial', truncated: true, spillPath: 'C:\\spill.txt' },
    stderr: { text: '', truncated: false },
  })
  ok('render: truncated stream keeps the spill notice', truncatedText === 'partial\n[output truncated; full output: C:\\spill.txt]', json(truncatedText))

  // presentCall + presentResult error path.
  const host = createHost()
  const tool = applyTool(host)
  const call = tool.presentCall({ description: 'List files', command: 'Get-ChildItem', workdir: 'sub' })
  ok('presentCall returns a terminal card with title/description/cwd', json(call) === json({ card: 'terminal', title: 'Get-ChildItem', description: 'List files', cwd: 'sub' }),
    json(call))
  const errorView = tool.presentResult({ description: 'Boom', command: 'throw 1' }, { content: [{ type: 'text', text: 'Error: invalid arguments: bad\n\n' }], isError: true })
  ok('presentResult renders errors as a generic console block', errorView.card === 'generic' && json(errorView.content) === json([{ type: 'text', text: '```console\nError: invalid arguments: bad\n```' }]),
    json(errorView))
}

// ---------------------------------------------------------------------------
// 3. Argument validation and escalation
// ---------------------------------------------------------------------------
async function escalationTests(): Promise<void> {
  section('3. argument validation + escalation approval')
  const baseHost = createHost()
  const baseTool = applyTool(baseHost)
  const exec = makeExec().exec
  const invalidCommand = await runTool(baseTool, { description: 'Blank', command: '   ' }, exec)
  ok('blank command is an argument error', code(invalidCommand.error) === 'INVALID_ARGS' && baseHost.poolCalls.length === 0, `code=${code(invalidCommand.error)} message=${msg(invalidCommand.error)}`)
  const invalidDescription = await runTool(baseTool, { description: '  ', command: 'Write-Output hi' }, exec)
  ok('blank description is an argument error', code(invalidDescription.error) === 'INVALID_ARGS' && baseHost.poolCalls.length === 0, `code=${code(invalidDescription.error)}`)
  const invalidTimeout = await runTool(baseTool, { description: 'Zero timeout', command: 'Write-Output hi', timeoutMs: 0 }, exec)
  ok('non-positive timeoutMs is an argument error', code(invalidTimeout.error) === 'INVALID_ARGS' && baseHost.poolCalls.length === 0, `code=${code(invalidTimeout.error)}`)
  const background = await runTool(baseTool, { description: 'Background', command: 'Write-Output hi', run_in_background: true }, exec)
  ok('run_in_background is rejected while disabled', background.error !== undefined && /run_in_background/.test(msg(background.error)) && baseHost.poolCalls.length === 0,
    `code=${code(background.error)} message=${msg(background.error)}`)
  const unpaired = await runTool(baseTool, { description: 'Unpaired', command: 'Write-Output hi', sandbox_permissions: 'workspace-write' }, exec)
  ok('sandbox_permissions without justification is rejected', unpaired.error !== undefined && baseHost.poolCalls.length === 0 && baseHost.approvalRequests.length === 0,
    `code=${code(unpaired.error)} message=${msg(unpaired.error)}`)

  // danger-full-access request is refused before any approval prompt.
  const fullHost = createHost({ policy: { mode: 'read-only', workspaceRoot: WS } })
  const fullTool = applyTool(fullHost)
  const full = await runTool(fullTool, { description: 'Full', command: 'Write-Output hi', sandbox_permissions: 'danger-full-access', justification: 'need everything' }, makeExec().exec)
  ok('danger-full-access escalation is rejected before approval', code(full.error) === 'INVALID_ARGS' && /danger-full-access/.test(msg(full.error))
    && fullHost.approvalRequests.length === 0 && fullHost.poolCalls.length === 0,
  `code=${code(full.error)} approvals=${fullHost.approvalRequests.length} message=${msg(full.error)}`)

  // Allowed escalation read-only -> workspace-write.
  const allowedHost = createHost({ policy: { mode: 'read-only', workspaceRoot: WS } })
  const allowedTool = applyTool(allowedHost)
  const allowedExec = makeExec().exec
  const allowedArgs = { description: 'Write', command: 'Set-Content -Path x.txt -Value y', sandbox_permissions: 'workspace-write', justification: 'need write' }
  const allowed = await runTool(allowedTool, allowedArgs, allowedExec)
  const approval = allowedHost.approvalRequests[0]
  ok('escalation request is routed through approveEscalation for tool pwsh',
    allowed.error === undefined && approval !== undefined && approval.toolName === 'pwsh' && approval.callId === 'call-1'
      && approval.agent === allowedExec.agent && approval.signal === allowedExec.signal
      && approval.reason === 'escalate sandbox to workspace-write: need write',
  approval === undefined ? `error=${msg(allowed.error)}` : json({ toolName: approval.toolName, callId: approval.callId, reason: approval.reason }))
  ok('approved mode is what reaches the pool and the result', allowedHost.poolCalls[0]?.mode === 'workspace-write' && allowed.value.sandbox.mode === 'workspace-write'
    && allowed.value.commandRecord.mode === 'workspace-write',
  `requestMode=${String(allowedHost.poolCalls[0]?.mode)} resultMode=${String(allowed.value?.sandbox.mode)}`)

  // Rejected escalation.
  const rejectedHost = createHost({ policy: { mode: 'read-only', workspaceRoot: WS }, approvalOutcome: 'rejected' })
  const rejectedTool = applyTool(rejectedHost)
  const rejected = await runTool(rejectedTool, { description: 'Write', command: 'Set-Content x.txt y', sandbox_permissions: 'workspace-write', justification: 'need write' }, makeExec().exec)
  ok('rejected escalation stops before the pool', rejected.error !== undefined && code(rejected.error) === 'SANDBOX_ESCALATION_REJECTED'
    && /rejected/.test(msg(rejected.error)) && rejectedHost.poolCalls.length === 0,
  `code=${code(rejected.error)} message=${msg(rejected.error)}`)

  // Missing approval service.
  const missingHost = createHost({ policy: { mode: 'read-only', workspaceRoot: WS }, approvalMissing: true })
  const missingTool = applyTool(missingHost)
  const missing = await runTool(missingTool, { description: 'Write', command: 'Set-Content x.txt y', sandbox_permissions: 'workspace-write', justification: 'need write' }, makeExec().exec)
  ok('missing approval service fails closed', missing.error !== undefined && code(missing.error) === 'SANDBOX_ESCALATION_UNAVAILABLE'
    && /no approval service is composed/.test(msg(missing.error)) && missingHost.poolCalls.length === 0,
  `code=${code(missing.error)} message=${msg(missing.error)}`)

  // Session standing mode danger-full-access.
  const standingHost = createHost({ policy: { mode: 'danger-full-access', workspaceRoot: WS } })
  const standingTool = applyTool(standingHost)
  const standing = await runTool(standingTool, { description: 'Full', command: 'Write-Output hi' }, makeExec().exec)
  ok('standing danger-full-access is refused by the pool backend', code(standing.error) === 'INVALID_ARGS' && /danger-full-access/.test(msg(standing.error))
    && standingHost.poolCalls.length === 0,
  `code=${code(standing.error)} message=${msg(standing.error)}`)

  // read-only standing without escalation still runs statelessly.
  const readOnlyHost = createHost({ policy: { mode: 'read-only', workspaceRoot: WS } })
  const readOnlyTool = applyTool(readOnlyHost)
  const readOnly = await runTool(readOnlyTool, { description: 'Read', command: 'Get-Content x.txt' }, makeExec().exec)
  ok('standing read-only reaches the pool in read-only mode', readOnly.error === undefined && readOnlyHost.poolCalls[0]?.mode === 'read-only'
    && readOnly.value.sandbox.mode === 'read-only', `mode=${String(readOnlyHost.poolCalls[0]?.mode)}`)
}

// ---------------------------------------------------------------------------
// 4. workdir handling
// ---------------------------------------------------------------------------
async function workdirTests(): Promise<void> {
  section('4. workdir resolution and application')
  // Same as workspace root: no prefix.
  const sameHost = createHost({ cwd: WS })
  const sameTool = applyTool(sameHost)
  const same = await runTool(sameTool, { description: 'Same dir', command: 'Write-Output hi' }, makeExec().exec)
  ok('workdir equal to the workspace root adds no prefix', same.error === undefined && sameHost.poolCalls[0]?.command === 'Write-Output hi'
    && same.value.cwd === WS, `command=${json(sameHost.poolCalls[0]?.command)} cwd=${String(same.value?.cwd)}`)

  // Relative workdir resolved against the Session cwd from workingDirectory.ensure.
  const relativeHost = createHost({ cwd: WS })
  const relativeTool = applyTool(relativeHost)
  const relativeExec = makeExec().exec
  const relative = await runTool(relativeTool, { description: 'Sub dir', command: 'Write-Output hi', workdir: 'sub' }, relativeExec)
  ok('relative workdir is resolved against the Session cwd and applied in the command',
    relative.error === undefined && relativeHost.ensured[0] === relativeExec.agent
      && relativeHost.poolCalls[0]?.command === "Set-Location -LiteralPath 'C:\\dsh_pool_tool_ws\\sub'; Write-Output hi"
      && relative.value.cwd === 'C:\\dsh_pool_tool_ws\\sub',
  `command=${json(relativeHost.poolCalls[0]?.command)} cwd=${String(relative.value?.cwd)}`)

  // Absolute workdir with a quote and space.
  const absoluteHost = createHost({ cwd: WS })
  const absoluteTool = applyTool(absoluteHost)
  const absoluteDir = "D:\\other dir\\o'brien"
  const absolute = await runTool(absoluteTool, { description: 'Other dir', command: 'Write-Output hi', workdir: absoluteDir }, makeExec().exec)
  ok('absolute workdir is single-quote escaped in the Set-Location prefix',
    absolute.error === undefined && absoluteHost.poolCalls[0]?.command === "Set-Location -LiteralPath 'D:\\other dir\\o''brien'; Write-Output hi"
      && absolute.value.cwd === absoluteDir,
  `command=${json(absoluteHost.poolCalls[0]?.command)}`)

  // No workingDirectory service: relative workdir resolves against the policy root.
  const fallbackHost = createHost({ workingDirectory: false })
  const fallbackTool = applyTool(fallbackHost)
  const fallback = await runTool(fallbackTool, { description: 'Fallback dir', command: 'Write-Output hi', workdir: 'nested' }, makeExec().exec)
  ok('without workingDirectory the policy workspace root is the base for relative workdirs',
    fallback.error === undefined && fallbackHost.poolCalls[0]?.command === "Set-Location -LiteralPath 'C:\\dsh_pool_tool_ws\\nested'; Write-Output hi"
      && fallback.value.cwd === 'C:\\dsh_pool_tool_ws\\nested',
  `command=${json(fallbackHost.poolCalls[0]?.command)}`)

  // The policy root (not the workingDirectory reply) defines the pool boundary.
  const otherCwdHost = createHost({ cwd: 'C:\\some\\other\\cwd' })
  const otherCwdTool = applyTool(otherCwdHost)
  const otherCwd = await runTool(otherCwdTool, { description: 'Other cwd', command: 'Write-Output hi' }, makeExec().exec)
  ok('pool workspaceRoot stays the policy root when the Session cwd differs, and the default workdir is applied via Set-Location',
    otherCwd.error === undefined && otherCwdHost.poolCalls[0]?.workspaceRoot === WS
      && otherCwdHost.poolCalls[0]?.command === "Set-Location -LiteralPath 'C:\\some\\other\\cwd'; Write-Output hi"
      && otherCwd.value.cwd === 'C:\\some\\other\\cwd',
  `workspaceRoot=${String(otherCwdHost.poolCalls[0]?.workspaceRoot)} command=${json(otherCwdHost.poolCalls[0]?.command)} cwd=${String(otherCwd.value?.cwd)}`)
}

// ---------------------------------------------------------------------------
// 5. Lifecycle
// ---------------------------------------------------------------------------
async function lifecycleTests(): Promise<void> {
  section('5. Session lifecycle wiring')
  const defaultHost = createHost()
  applyTool(defaultHost)
  ok('default apply listens to session/disposed only', defaultHost.listeners.get('session/created') === undefined
    && (defaultHost.listeners.get('session/disposed')?.size ?? 0) === 1,
  json([...defaultHost.listeners.entries()].map(([name, set]) => [name, set.size])))

  defaultHost.emit('session/disposed', { id: 'session-1' })
  await sleep(0)
  ok('session/disposed calls deactivateSession(sessionId, "session-disposed")',
    json(defaultHost.deactivated) === json([{ sessionId: 'session-1', reason: 'session-disposed' }]),
    json(defaultHost.deactivated))

  const prewarmHost = createHost()
  applyTool(prewarmHost, { prewarmOnSessionCreated: true })
  ok('prewarm config adds the session/created listener', (prewarmHost.listeners.get('session/created')?.size ?? 0) === 1
    && (prewarmHost.listeners.get('session/disposed')?.size ?? 0) === 1,
  json([...prewarmHost.listeners.entries()].map(([name, set]) => [name, set.size])))
  prewarmHost.emit('session/created', { id: 'session-1' })
  await sleep(0)
  ok('session/created pre-warms the confined key (workspace-write)',
    json(prewarmHost.activated) === json([{ sessionId: 'session-1', workspaceRoot: WS, mode: 'workspace-write' }]),
    json(prewarmHost.activated))

  const readOnlyHost = createHost({ policy: { mode: 'read-only', workspaceRoot: WS } })
  applyTool(readOnlyHost, { prewarmOnSessionCreated: true })
  readOnlyHost.emit('session/created', { id: 'session-ro' })
  await sleep(0)
  ok('session/created pre-warms a read-only key', json(readOnlyHost.activated) === json([{ sessionId: 'session-ro', workspaceRoot: WS, mode: 'read-only' }]),
    json(readOnlyHost.activated))

  const fullHost = createHost({ policy: { mode: 'danger-full-access', workspaceRoot: WS } })
  applyTool(fullHost, { prewarmOnSessionCreated: true })
  fullHost.emit('session/created', { id: 'session-full' })
  await sleep(0)
  ok('danger-full-access Session is not pre-warmed', fullHost.activated.length === 0, json(fullHost.activated))

  const policyFailureHost = createHost({ policyError: new Error('invalid root') })
  applyTool(policyFailureHost, { prewarmOnSessionCreated: true })
  const policyFailure = syncFailure(() => policyFailureHost.emit('session/created', { id: 'session-bad' }))
  await sleep(0)
  ok('policy failure in session/created is contained and warned',
    policyFailure.error === undefined && policyFailureHost.warnings.some((message) => message.includes('prewarm skipped')) && policyFailureHost.activated.length === 0,
  json(policyFailureHost.warnings))

  const activateFailureHost = createHost({ activateError: new Error('maxSessions reached') })
  applyTool(activateFailureHost, { prewarmOnSessionCreated: true })
  const activateFailure = syncFailure(() => activateFailureHost.emit('session/created', { id: 'session-1' }))
  await sleep(10)
  ok('activate rejection is contained and warned', activateFailure.error === undefined
    && activateFailureHost.warnings.some((message) => message.includes('prewarm failed') && message.includes('maxSessions reached')),
  json(activateFailureHost.warnings))

  const noDisposeHost = createHost()
  applyTool(noDisposeHost, { deactivateOnSessionDisposed: false })
  ok('deactivateOnSessionDisposed: false removes the disposal listener',
    (noDisposeHost.listeners.get('session/disposed')?.size ?? 0) === 0 && (noDisposeHost.listeners.get('session/created')?.size ?? 0) === 0,
  json([...noDisposeHost.listeners.entries()].map(([name, set]) => [name, set.size])))

  const deactivateFailureHost = createHost({ deactivateError: new Error('cleanup failed') })
  applyTool(deactivateFailureHost)
  const deactivateFailure = syncFailure(() => deactivateFailureHost.emit('session/disposed', { id: 'session-1' }))
  await sleep(10)
  ok('deactivate rejection is contained and warned', deactivateFailure.error === undefined
    && deactivateFailureHost.warnings.some((message) => message.includes('deactivation failed') && message.includes('cleanup failed')),
  json(deactivateFailureHost.warnings))
}

// ---------------------------------------------------------------------------
// 6. Real ShellPool rounds (still fake Cordis ctx)
// ---------------------------------------------------------------------------
async function realPoolTests(): Promise<void> {
  section('6. real ShellPool + real pwsh through the registered tool')
  const runRoot = mkdtempSync(join(HERE, '.tmp-test-'))
  const workspace = join(runRoot, 'ws')
  mkdirSync(workspace, { recursive: true })
  const tempRoot = join(runRoot, 'pool-temp')
  const pool = new ShellPool({
    dshRoot: DSH_ROOT,
    pwshPath: PWSH,
    tempRoot,
    buffer: 0,
    spareTarget: 1,
    maxBoundPerSession: 1,
    idleRetentionMs: 60_000,
    maxSessions: 4,
    maxPoolShells: 16,
    idleRecycleMs: 120_000,
    sweepIntervalMs: 100,
    pollIntervalMs: 0,
    retryDelayMs: 100,
  })
  try {
    const host = createHost({ policy: { mode: 'workspace-write', workspaceRoot: workspace }, cwd: workspace })
    host.ctx.shellPool = {
      execute: (request: CommandRequest) => pool.execute(request),
      activate: (key: PoolKey) => pool.activate(key),
      deactivateSession: (sessionId: string, reason?: string) => pool.deactivateSession(sessionId, reason),
    }
    const tool = applyTool(host)

    // 6.1 workspace-write success through the real pool.
    const args = { description: 'Compute the sum', command: '40+2' }
    const okExec = makeExec().exec
    const success = await runTool(tool, args, okExec)
    const value = success.value
    const text = value === undefined ? '' : (outputText(tool, args, value)[0] as { text: string }).text
    ok('real pool: workspace-write command runs and adapts',
      success.error === undefined && value !== undefined && value.stdout.text.trim() === '42' && value.exitCode === 0
        && value.kind === 'foreground' && value.cwd === workspace && value.timedOut === false && value.aborted === false,
    `error=${msg(success.error)} exit=${String(value?.exitCode)} stdout=${json(value?.stdout?.text)} cwd=${String(value?.cwd)}`)
    ok('real pool: CommandRecord attribution matches the request',
      value !== undefined && value.commandRecord.command === '40+2' && value.commandRecord.sessionId === 'session-1'
        && value.commandRecord.routing === 'pool' && value.commandRecord.isolation === 'reset'
        && value.commandRecord.workspaceRoot === workspace && value.commandRecord.mode === 'workspace-write'
        && value.commandRecord.sandbox.mode === 'workspace-write' && value.commandRecord.sandbox.denied === false
        && typeof value.commandRecord.pid === 'number' && value.commandRecord.completed === true,
    value === undefined ? 'no value' : json({ commandId: value.commandRecord.commandId, routing: value.commandRecord.routing, isolation: value.commandRecord.isolation, pid: value.commandRecord.pid, mode: value.commandRecord.mode }))
    ok('real pool: rendered text is the command output and the record rides in presentationMeta',
      text.trim() === '42' && !text.includes('[exit code') && !text.includes('[stderr]')
        && (tool.output as any).presentationMeta(args, value).commandRecord === value.commandRecord,
    `text=${json(text)}`)

    // 6.2 workdir prefix actually changes the working directory.
    const dirArgs = { description: 'Print working directory', command: '(Get-Location).ProviderPath', workdir: 'sub' }
    mkdirSync(join(workspace, 'sub'))
    const dirResult = await runTool(tool, dirArgs, makeExec().exec)
    ok('real pool: workdir prefix runs the command in the requested directory',
      dirResult.error === undefined && dirResult.value.cwd === join(workspace, 'sub')
        && dirResult.value.stdout.text.trim().toLowerCase() === join(workspace, 'sub').toLowerCase()
        && dirResult.value.commandRecord.command.startsWith("Set-Location -LiteralPath '"),
    `error=${msg(dirResult.error)} stdout=${json(dirResult.value?.stdout?.text)} command=${json(dirResult.value?.commandRecord?.command)}`)

    // 6.3 timeout: the pool kills the command tree and the tool reports the marker.
    const timeoutArgs = { description: 'Sleep past timeout', command: 'Start-Sleep -Seconds 30', timeoutMs: 1200 }
    const startedAt = performance.now()
    const timeout = await runTool(tool, timeoutArgs, makeExec().exec)
    const timeoutMs = Math.round(performance.now() - startedAt)
    const timeoutText = timeout.value === undefined ? '' : (outputText(tool, timeoutArgs, timeout.value)[0] as { text: string }).text
    ok('real pool: timeout settles as a foreground result with exitCode 1, the timeout marker and the exit-code marker (official pwsh-local timeout semantics)',
      timeout.error === undefined && timeout.value !== undefined && timeout.value.timedOut === true && timeout.value.exitCode === 1
        && timeout.value.sandbox.mode === 'workspace-write' && timeout.value.commandRecord.timedOut === true && timeout.value.commandRecord.exitCode === 1
        && timeout.value.commandRecord.completed === false && timeoutText.includes('[timed out after 1200ms]') && timeoutText.includes('[exit code: 1]')
        && !timeoutText.includes('[exit code: null]') && timeoutMs >= 1100 && timeoutMs < 8000,
    `error=${msg(timeout.error)} elapsed=${timeoutMs}ms timedOut=${String(timeout.value?.timedOut)} text=${json(timeoutText)}`)
    const timeoutView = timeout.value === undefined ? undefined : tool.presentResult(timeoutArgs, { content: outputText(tool, timeoutArgs, timeout.value), isError: false })
    ok('real pool: timeout presentation keeps the timeout marker body and has an exit pill exitCode=1',
      timeoutView?.card === 'terminal' && timeoutView.exitCode === 1
        && timeoutView.output?.includes('[timed out after 1200ms]') === true && timeoutView.output?.includes('[exit code:') !== true,
    json(timeoutView))

    // 6.4 read-only: a workspace write is denied, classified, and rendered with the hint.
    const readOnlyHost = createHost({ policy: { mode: 'read-only', workspaceRoot: workspace }, cwd: workspace })
    readOnlyHost.ctx.shellPool = host.ctx.shellPool
    const readOnlyTool = applyTool(readOnlyHost)
    const denyArgs = { description: 'Attempt a read-only write', command: "Set-Content -LiteralPath 'ro-deny.txt' -Value blocked" }
    const denied = await runTool(readOnlyTool, denyArgs, makeExec().exec)
    const deniedText = denied.value === undefined ? '' : (outputText(readOnlyTool, denyArgs, denied.value)[0] as { text: string }).text
    ok('real pool: read-only write is denied and classified',
      denied.error === undefined && denied.value !== undefined && denied.value.exitCode !== 0 && denied.value.exitCode !== null
        && denied.value.sandbox.mode === 'read-only' && denied.value.sandbox.denied === true
        && denied.value.commandRecord.mode === 'read-only' && denied.value.commandRecord.isolation === 'oneshot'
        && existsSync(join(workspace, 'ro-deny.txt')) === false,
    `error=${msg(denied.error)} exit=${String(denied.value?.exitCode)} denied=${String(denied.value?.sandbox?.denied)} isolation=${String(denied.value?.commandRecord?.isolation)} text=${json(deniedText)}`)
    ok('real pool: denial rendering carries the marker and the read-only escalation hint',
      deniedText.includes('[sandbox: file access denied under read-only mode]')
        && deniedText.includes('[sandbox: escalation available — retry this exact command once with sandbox_permissions')
        && deniedText.endsWith('[exit code: 1]'),
    json(deniedText))
    const deniedView = denied.value === undefined ? undefined : readOnlyTool.presentResult(denyArgs, { content: outputText(readOnlyTool, denyArgs, denied.value), isError: false })
    ok('real pool: denial presentation keeps the marker body and the exit pill', deniedView?.card === 'terminal' && deniedView.exitCode === 1
      && deniedView.output?.includes('[sandbox: file access denied under read-only mode]'),
    json(deniedView))
  } finally {
    await pool.dispose()
    rmSync(runRoot, { recursive: true, force: true })
  }
  ok('real pool: run root cleaned up', existsSync(runRoot) === false && pool.stats().activeSessions === 0, `runRootExists=${existsSync(runRoot)}`)
}

async function main(): Promise<void> {
  await staticTests()
  await executeTests()
  await renderTests()
  await escalationTests()
  await workdirTests()
  await lifecycleTests()
  await realPoolTests()
  const pass = results.filter((line) => line.startsWith('PASS')).length
  const fail = results.filter((line) => line.startsWith('FAIL')).length
  record(`--- END: ${pass} PASS, ${fail} FAIL ---`)
  if (fail > 0) process.exitCode = 1
}

main().catch((error: unknown) => {
  record(`FATAL | ${msg(error)}`)
  console.error(error)
  process.exitCode = 1
})
