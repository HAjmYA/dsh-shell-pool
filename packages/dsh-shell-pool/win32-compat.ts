/**
 * Self-contained Win32 FFI compatibility layer for an installed DSH build.
 *
 * The installed `@deepseek-ai/dsh-win32-process@0.4.0-alpha.1` package exposes
 * only part of its internal FFI helpers from `lib/index.js`, and Node refuses
 * to strip types from the package's `src/*.ts` files under `node_modules`.
 * This module reproduces the small subset used by `core.ts` from the
 * MIT-licensed DeepSeek Harness sources (`packages/subprocess/win32-process`
 * and `packages/shell/pwsh-sandbox/src/helpers.ts`). Struct names are prefixed
 * to avoid colliding with the installed package's own Koffi registrations.
 *
 * Attribution and the upstream MIT license are in the repository LICENSE.
 */

/** Win32 constants used by the pool core (identical to DSH's abi.ts). */
export const POOL_ABI = {
  STARTF_USESTDHANDLES: 0x00000100,
  STARTF_USESHOWWINDOW: 0x00000001,
  SW_HIDE: 0,
  HANDLE_FLAG_INHERIT: 0x1,
  WAIT_TIMEOUT: 258,
  CREATE_SUSPENDED: 0x4,
  ERROR_BROKEN_PIPE: 109,
  ERROR_NO_DATA: 232,
  JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: 0x00002000,
  JOB_OBJECT_LIMIT_BREAKAWAY_OK: 0x00000800,
  JobObjectBasicAccountingInformation: 1,
  JobObjectExtendedLimitInformation: 9,
  JOBOBJECT_BASIC_ACCOUNTING_SIZE: 48,
  JOBOBJECT_BASIC_ACCOUNTING_ACTIVE_PROCESSES_OFFSET: 40,
  JOBOBJECT_EXTENDED_LIMIT_SIZE: 144,
  JOBOBJECT_EXTENDED_LIMIT_FLAGS_OFFSET: 16,
  STARTUPINFOW_SIZE: 104,
  PROCESS_INFORMATION_SIZE: 24,
  FORMAT_MESSAGE_FROM_SYSTEM: 0x00001000,
  FORMAT_MESSAGE_IGNORE_INSERTS: 0x00000200,
} as const

class Win32Error extends Error {
  readonly api: any
  readonly win32Code: number

  constructor(api: any, name: string, win32Code: number, detail?: string) {
    super(`${name} failed (Win32 ${win32Code})${detail === undefined ? '' : `: ${detail}`}`)
    this.name = 'Win32Error'
    this.api = api
    this.win32Code = win32Code
  }
}

/**
 * Build the subset of DSH's win32-process bindings the pool needs.
 * @param koffi - the Koffi module resolved beside the installed DSH package.
 * @returns `{ abi, ffi, processMod, helpers }` shaped like the source modules.
 */
export function createInstalledWin32(koffi: any): { abi: any; ffi: any; processMod: any; helpers: any } {
  const abi = POOL_ABI
  const PVOID = koffi.pointer('void')
  const PPVOID = koffi.pointer(PVOID)
  const STARTUPINFOW = koffi.struct('DSH_POOL_STARTUPINFOW', {
    cb: 'uint32', lpReserved: 'str16', lpDesktop: 'str16', lpTitle: 'str16',
    dwX: 'uint32', dwY: 'uint32', dwXSize: 'uint32', dwYSize: 'uint32',
    dwXCountChars: 'uint32', dwYCountChars: 'uint32', dwFillAttribute: 'uint32',
    dwFlags: 'uint32', wShowWindow: 'uint16', cbReserved2: 'uint16',
    lpReserved2: koffi.pointer('uint8'), hStdInput: PVOID, hStdOutput: PVOID, hStdError: PVOID,
  })
  const PROCESS_INFORMATION = koffi.struct('DSH_POOL_PROCESS_INFORMATION', {
    hProcess: PVOID, hThread: PVOID, dwProcessId: 'uint32', dwThreadId: 'uint32',
  })
  if (STARTUPINFOW.size !== abi.STARTUPINFOW_SIZE) {
    throw new Error(`STARTUPINFOW layout mismatch: koffi computed ${STARTUPINFOW.size}, expected ${abi.STARTUPINFOW_SIZE}`)
  }
  if (PROCESS_INFORMATION.size !== abi.PROCESS_INFORMATION_SIZE) {
    throw new Error(`PROCESS_INFORMATION layout mismatch: koffi computed ${PROCESS_INFORMATION.size}, expected ${abi.PROCESS_INFORMATION_SIZE}`)
  }

  const kernel32 = koffi.load('kernel32.dll')
  const advapi32 = koffi.load('advapi32.dll')
  const node = koffi.load(null)
  const bind = (lib: any, name: string, result: any, args: any[]): any => lib.func('__stdcall', name, result, args)
  const bindingContext = { kernel32, advapi32, bind }
  const api: any = {
    closeHandle: bind(kernel32, 'CloseHandle', 'int', [PVOID]),
    getLastError: bind(kernel32, 'GetLastError', 'uint32', []),
    getFileType: bind(kernel32, 'GetFileType', 'uint32', [PVOID]),
    formatMessageW: bind(kernel32, 'FormatMessageW', 'uint32', [
      'uint32', PVOID, 'uint32', 'uint32', PVOID, 'uint32', PVOID,
    ]),
    createPipe: bind(kernel32, 'CreatePipe', 'int', [PPVOID, PPVOID, PVOID, 'uint32']),
    setHandleInformation: bind(kernel32, 'SetHandleInformation', 'int', [PVOID, 'uint32', 'uint32']),
    createProcessAsUserW: bind(advapi32, 'CreateProcessAsUserW', 'int', [
      PVOID, 'str16', 'str16', PVOID, PVOID, 'int', 'uint32', PVOID, 'str16',
      koffi.pointer(STARTUPINFOW), koffi.pointer(PROCESS_INFORMATION),
    ]),
    createProcessW: bind(kernel32, 'CreateProcessW', 'int', [
      'str16', 'str16', PVOID, PVOID, 'int', 'uint32', PVOID, 'str16',
      koffi.pointer(STARTUPINFOW), koffi.pointer(PROCESS_INFORMATION),
    ]),
    readFile: bind(kernel32, 'ReadFile', 'int', [PVOID, PVOID, 'uint32', koffi.pointer('uint32'), PVOID]),
    peekNamedPipe: bind(kernel32, 'PeekNamedPipe', 'int', [
      PVOID, PVOID, 'uint32', koffi.pointer('uint32'), koffi.pointer('uint32'), koffi.pointer('uint32'),
    ]),
    waitForSingleObject: bind(kernel32, 'WaitForSingleObject', 'uint32', [PVOID, 'uint32']),
    getExitCodeProcess: bind(kernel32, 'GetExitCodeProcess', 'int', [PVOID, koffi.pointer('uint32')]),
    createJobObjectW: bind(kernel32, 'CreateJobObjectW', PVOID, [PVOID, 'str16']),
    setInformationJobObject: bind(kernel32, 'SetInformationJobObject', 'int', [PVOID, 'int', PVOID, 'uint32']),
    queryInformationJobObject: bind(kernel32, 'QueryInformationJobObject', 'int', [
      PVOID, 'int', PVOID, 'uint32', PVOID,
    ]),
    assignProcessToJobObject: bind(kernel32, 'AssignProcessToJobObject', 'int', [PVOID, PVOID]),
    resumeThread: bind(kernel32, 'ResumeThread', 'uint32', [PVOID]),
    terminateProcess: bind(kernel32, 'TerminateProcess', 'int', [PVOID, 'uint32']),
    terminateJobObject: bind(kernel32, 'TerminateJobObject', 'int', [PVOID, 'uint32']),
    getStdHandle: bind(kernel32, 'GetStdHandle', PVOID, ['int']),
    uvGetOsfhandle: node.func('uv_get_osfhandle', PVOID, ['int']),
  }

  const isNullPtr = (value: any): boolean => value === null || value === undefined || value === 0n
  const allocPtrSlot = () => koffi.alloc(PVOID, 1)
  const allocUint32 = () => koffi.alloc('uint32', 1)
  const decodePtr = (slot: any) => {
    const value = koffi.decode(slot, PVOID)
    return isNullPtr(value) ? null : value
  }
  const decodeUint32 = (slot: any) => koffi.decode(slot, 'uint32')
  const allocStartupInfo = () => koffi.alloc(STARTUPINFOW, 1)
  const encodeStartupInfo = (startupInfo: any, fields: any): void => {
    koffi.encode(startupInfo, STARTUPINFOW, fields)
  }
  const allocProcessInfo = () => koffi.alloc(PROCESS_INFORMATION, 1)
  const decodeProcessInfo = (processInfo: any) => koffi.decode(processInfo, PROCESS_INFORMATION)

  const errorText = (bindings: any, win32Code: number): string => {
    const buffer = Buffer.alloc(1024)
    const length = bindings.formatMessageW(
      abi.FORMAT_MESSAGE_FROM_SYSTEM | abi.FORMAT_MESSAGE_IGNORE_INSERTS,
      null, win32Code, 0, buffer, buffer.length / 2, null,
    )
    return length === 0 ? '' : buffer.subarray(0, length * 2).toString('utf16le').trim()
  }
  const throwLastError = (bindings: any, name: string, detail?: string): never => {
    const win32Code = bindings.getLastError()
    throw new Win32Error(bindings, name, win32Code, detail ?? errorText(bindings, win32Code))
  }
  const extendWin32ProcessBindings = (create: (context: any) => any): any => ({ ...api, ...create(bindingContext) })

  const quoteArg = (argument: string): string => {
    if (argument === '') return '""'
    if (!/[\s"]/u.test(argument)) return argument
    let quoted = '"'
    for (let index = 0; index < argument.length; index++) {
      let backslashes = 0
      while (index < argument.length && argument.charAt(index) === '\\') {
        backslashes += 1
        index += 1
      }
      if (index === argument.length) {
        quoted += '\\'.repeat(backslashes * 2)
      } else if (argument.charAt(index) === '"') {
        quoted += '\\'.repeat(backslashes * 2 + 1) + '"'
      } else {
        quoted += '\\'.repeat(backslashes) + argument.charAt(index)
      }
    }
    return quoted + '"'
  }
  const buildCommandLine = (program: string, args: readonly string[]): string => [program, ...args].map(quoteArg).join(' ')
  const isJobEmpty = (bindings: any, job: any): boolean => {
    const information = Buffer.alloc(abi.JOBOBJECT_BASIC_ACCOUNTING_SIZE)
    if (bindings.queryInformationJobObject(job, abi.JobObjectBasicAccountingInformation, information, information.length, null) === 0) {
      throwLastError(bindings, 'QueryInformationJobObject', 'active process count')
    }
    return information.readUInt32LE(abi.JOBOBJECT_BASIC_ACCOUNTING_ACTIVE_PROCESSES_OFFSET) === 0
  }

  const matchesSignature = (exitCode: number | null, stderr: string, signatures: readonly string[]): boolean => {
    if (exitCode === null || exitCode === 0) return false
    const lowered = stderr.toLowerCase()
    return signatures.some(signature => lowered.includes(signature.toLowerCase()))
  }
  const classifyDenial = (result: { exitCode: number | null; stderr: { text: string } }, signatures: readonly string[]): boolean =>
    matchesSignature(result.exitCode, result.stderr.text, signatures)
  const classifyRunnerFailure = (exitCode: number | null, stderr: string, rules: readonly any[]): { detail: string } | undefined => {
    if (exitCode === null || exitCode === 0) return undefined
    const lines = stderr.split(/\r?\n/)
    for (const rule of rules) {
      if (rule.allowedExitCodes !== undefined && !rule.allowedExitCodes.includes(exitCode)) continue
      const informationalLines = new Set((rule.informationalLines ?? []).map((line: string) => line.toLowerCase()))
      const fatalSignatures = rule.fatalSignatures
        .filter((signature: string) => signature.trim().length > 0)
        .map((signature: string) => signature.toLowerCase())
      for (const line of lines) {
        const lowered = line.toLowerCase()
        if (informationalLines.has(lowered)) continue
        if (fatalSignatures.some((signature: string) => lowered.includes(signature))) return { detail: line }
      }
    }
    return undefined
  }

  return {
    abi,
    ffi: {
      allocPtrSlot, allocUint32, decodePtr, decodeUint32,
      allocStartupInfo, encodeStartupInfo, allocProcessInfo, decodeProcessInfo,
      extendWin32ProcessBindings, throwLastError,
    },
    processMod: { buildCommandLine, isJobEmpty },
    helpers: { classifyDenial, classifyRunnerFailure },
  }
}
