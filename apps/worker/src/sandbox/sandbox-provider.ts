import { isUtf8 } from 'node:buffer'
import { constants } from 'node:fs'
import { open, realpath, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import type { SandboxProviderKind, ToolTimeoutDeliveryState } from '@ai-devflow/shared'
export type { SandboxProviderKind }

export interface SandboxAcquireOptions {
  workspacePath: string
  env?: Readonly<Record<string, string>>
  signal?: AbortSignal
}
export interface SandboxHandle {
  readonly id: string
  readonly startMode?: 'cold' | 'warm'
}
export interface SandboxExecRequest {
  argv: readonly string[]
  /** Keep the sandbox usable for a bounded retry of the host's root listing. */
  readOnlyListing?: boolean
  timeoutMs?: number
  maxOutputBytes?: number
  signal?: AbortSignal
}
export interface SandboxExecResult {
  stdout: string
  stderr: string
  exitCode: number | null
  timedOut: boolean
  truncated: boolean
  invalidUtf8?: boolean
}
export interface SandboxFileOptions { maxBytes?: number; encoding?: 'utf8' | 'buffer' }
export type SandboxMeasurement = { cpuUsec: number; memoryPeakBytes: number }
export interface SandboxProvider {
  measure?(handle: SandboxHandle): Promise<SandboxMeasurement | null>
  readonly kind: SandboxProviderKind
  /** Some hosts can enumerate a workspace but cannot open files safely. */
  readonly supportsFileRead?: boolean
  acquire(options: SandboxAcquireOptions): Promise<SandboxHandle>
  exec(handle: SandboxHandle, command: SandboxExecRequest): Promise<SandboxExecResult>
  readFile(handle: SandboxHandle, relativePath: string, options?: SandboxFileOptions): Promise<string | Buffer>
  writeFile(handle: SandboxHandle, relativePath: string, content: string | Buffer, options?: SandboxFileOptions): Promise<void>
  release(handle: SandboxHandle): Promise<void>
}

export class SandboxSecurityError extends Error {}
export class SandboxDeliveryError extends Error {
  constructor(readonly deliveryState: ToolTimeoutDeliveryState) { super('Sandbox tool delivery: ' + deliveryState) }
}
export class SandboxReadOnlyError extends SandboxSecurityError {}

export function safeRelativePath(input: string) {
  if (!input || input.includes('\0') || input.includes('\\') || path.isAbsolute(input) ||
      /^[a-z]:/i.test(input) || input.split('/').includes('..')) throw new SandboxSecurityError('Invalid workspace path')
  const relative = path.posix.normalize(input)
  if (relative === '.') throw new SandboxSecurityError('File path required')
  return relative
}

export async function resolveWorkspaceFile(root: string, input: string) {
  const canonicalRoot = await realpath(root)
  const target = await realpath(path.join(canonicalRoot, safeRelativePath(input)))
  return safeRelativePath(path.relative(canonicalRoot, target).split(path.sep).join('/'))
}

// Open each component relative to a pinned directory descriptor. The realpath
// preflight allows internal symlinks, while O_NOFOLLOW closes the swap window.
export async function openWorkspaceFile(root: string, rootHandle: FileHandle, input: string) {
  const relative = await resolveWorkspaceFile(root, input)
  if (process.platform === 'darwin') {
    // Darwin fcntl.h exposes O_NOFOLLOW_ANY, which libuv does not export.
    return open(path.join(root, relative), constants.O_RDONLY | constants.O_NONBLOCK | 0x20000000)
  }
  if (process.platform !== 'linux') throw new SandboxSecurityError('Secure descriptor traversal unavailable')
  const parts = relative.split('/')
  const opened: FileHandle[] = []
  let parent = rootHandle
  try {
    for (const part of parts.slice(0, -1)) {
      parent = await open(descriptorPath(parent, part), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      opened.push(parent)
    }
    return await open(descriptorPath(parent, parts.at(-1)!), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  } finally {
    await Promise.all(opened.map(handle => handle.close()))
  }
}
function descriptorPath(parent: FileHandle, part: string) {
  return path.join(process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd', String(parent.fd), part)
}

export function boundedInteger(value: number, max: number, field: string) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new SandboxSecurityError(`Invalid ${field}`)
  return value
}
export function fileLimit(options?: SandboxFileOptions) {
  return boundedInteger(options?.maxBytes ?? 1_048_576, 16 * 1_048_576, 'file size limit')
}

const envKeys = new Set(['DEVFLOW_PROXY_URL','DEVFLOW_RUN_TOKEN','CI','NODE_ENV','TERM','LANG','HOME','PATH','DEVFLOW_JOB_ID'])
const runTokenShape = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/
const rawCredentialPrefix = /^(?:sk-|gh[pousr]_|github_pat_|AKIA[A-Z0-9]{16})/i
const secretInValue = /sk-|gh[pousr]_|github_pat_|AKIA[A-Z0-9]{16}|(?:api[_-]?key|secret|password|token)\s*[:=]/i
export function sandboxEnvironment(env: Readonly<Record<string, string>> = {}) {
  const clean: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (!envKeys.has(key) || typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) {
      throw new SandboxSecurityError('Unsafe sandbox environment')
    }
    const unsafeValue = key === 'DEVFLOW_RUN_TOKEN'
      ? !runTokenShape.test(value) || rawCredentialPrefix.test(value)
      : secretInValue.test(value)
    if (unsafeValue) throw new SandboxSecurityError('Unsafe sandbox environment')
    if (key === 'DEVFLOW_PROXY_URL') {
      const url = new URL(value)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new SandboxSecurityError('Invalid proxy URL')
      }
    }
    clean[key] = value
  }
  return clean
}

export function boundedOutput(maxBytes: number) {
  let remaining = maxBytes
  let truncated = false
  const stdout: Buffer[] = [], stderr: Buffer[] = []
  return {
    add(stream: 'stdout' | 'stderr', data: Buffer) {
      const count = Math.min(remaining, data.length)
      if (count) (stream === 'stdout' ? stdout : stderr).push(Buffer.from(data.subarray(0, count)))
      remaining -= count
      truncated ||= count < data.length
    },
    result() {
      const out = Buffer.concat(stdout), err = Buffer.concat(stderr)
      return { stdout: out.toString(), stderr: err.toString(), truncated,
        ...(!isUtf8(out) || !isUtf8(err) ? { invalidUtf8: true } : {}) }
    },
  }
}
