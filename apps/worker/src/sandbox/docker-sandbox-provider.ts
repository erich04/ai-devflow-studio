import { Standby } from './standby'
import { randomUUID } from 'node:crypto'
import { lstat, opendir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { runCommand, type CommandOptions, type CommandRunner } from './command-runner'
import { boundedInteger, fileLimit, safeRelativePath, sandboxEnvironment, SandboxSecurityError, SandboxDeliveryError,
  type SandboxAcquireOptions, type SandboxExecRequest, type SandboxFileOptions, type SandboxHandle, type SandboxProvider } from './sandbox-provider'

export interface DockerSandboxOptions {
  /** Unique to a single daemon process. Never derived from users, tokens or leases. */
  instanceId?:string
  image?: string
  readOnlyWorkspace?: boolean
  /** Start with an empty, private workspace and destroy it with the attempt. */
  ephemeralWorkspace?: boolean
  tmpfsSize?: string
  pidsLimit?: number
  memory?: string
  cpus?: number
  /** Operator-provisioned, dedicated internal bridge with only the host credential proxy attached. */
  internalProxyNetwork?: string
  commandRunner?: CommandRunner
}
function checkWorkspace(root: string) {
  if (!path.isAbsolute(root) || root === path.parse(root).root || root !== path.resolve(root) ||
      /[,"\r\n\0]|docker\.sock/i.test(root)) throw new SandboxSecurityError('Unsafe workspace mount')
}
function size(value: string) {
  if (!/^[1-9][0-9]{0,5}[kmg]$/.test(value)) throw new SandboxSecurityError('Invalid resource size')
  return value
}
export function buildDockerRunArgs(options: DockerSandboxOptions, name: string, root: string, env: Record<string,string>,
  verifiedNetworkId?: string) {
  checkWorkspace(root)
  sandboxEnvironment(env)
  if (!/^devflow-[a-z0-9-]{1,64}$/.test(name)) throw new SandboxSecurityError('Invalid container name')
  const image = options.image ?? 'python:3.13-alpine'
  if (!/^[a-z0-9][a-zA-Z0-9._:/@-]{0,254}$/.test(image)) throw new SandboxSecurityError('Invalid sandbox image')
  if (options.internalProxyNetwork !== undefined && (!validNetworkName(options.internalProxyNetwork) ||
      !verifiedNetworkId || !/^[a-f0-9]{64}$/.test(verifiedNetworkId))) throw new SandboxSecurityError('Unverified internal network')
  if (options.readOnlyWorkspace && (options.internalProxyNetwork || Object.keys(env).length))
    throw new SandboxSecurityError('Independent checks require an offline, credential-free sandbox')
  if (options.ephemeralWorkspace && options.readOnlyWorkspace)
    throw new SandboxSecurityError('Read-only workspace inputs cannot be discarded')
  const workspace = options.ephemeralWorkspace
    ? ['--tmpfs', '/workspace:rw,noexec,nosuid,nodev,size=64m,uid=65534,gid=65534,mode=0700']
    : ['--mount', `type=bind,source=${root},target=/workspace${options.readOnlyWorkspace ? ',readonly' : ''},bind-recursive=disabled`]
  if(options.instanceId!==undefined&&!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(options.instanceId))
    throw new SandboxSecurityError('Invalid worker instance')
  const memory=size(options.memory ?? '512m')
  const cpus = options.cpus ?? 1
  if (!Number.isFinite(cpus) || cpus <= 0 || cpus > 128) throw new SandboxSecurityError('Invalid CPU limit')
  return ['run', '--detach', '--rm', '--init', '--name', name, '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--read-only', '--user=65534:65534', '--tmpfs', `/tmp:rw,noexec,nosuid,nodev,size=${size(options.tmpfsSize ?? '64m')}`,
    `--pids-limit=${boundedInteger(options.pidsLimit ?? 128, 65535, 'PID limit')}`, `--memory=${memory}`, `--memory-swap=${memory}`,
    '--ipc=none','--log-driver=none',
    `--cpus=${cpus}`, `--network=${options.internalProxyNetwork ? verifiedNetworkId : 'none'}`,
    ...(options.instanceId?['--label','io.devflow.instance='+options.instanceId]:[]),
    ...workspace, '--workdir', '/workspace',
    ...Object.entries(env).flatMap(([key, value]) => ['--env', key === 'DEVFLOW_RUN_TOKEN' ? key : key + '=' + value]), '--entrypoint', '/usr/local/bin/python3',
    // --rm also reaps an orphan if its worker dies. Covers 5m standby + 15m task + cleanup.
    image, '-I', '-S', '-c', 'import signal; signal.alarm(1260); signal.pause()']
}
function validNetworkName(name: string) {
  return /^[a-z0-9][a-z0-9_-]{0,62}$/.test(name) && !['host','bridge','default','none'].includes(name)
}
async function inspectWorkspace(root: string, requireEmpty = false) {
  const pending = [root]
  while (pending.length) {
    const directory = await opendir(pending.pop()!)
    for await (const entry of directory) {
      if (requireEmpty) throw new SandboxSecurityError('An ephemeral workspace must start empty')
      if (/docker\.sock/i.test(entry.name) || entry.isSocket() || entry.isBlockDevice() || entry.isCharacterDevice()) {
        throw new SandboxSecurityError('Workspace contains a privileged mount source')
      }
      if (entry.isDirectory()) pending.push(path.join(directory.path, entry.name))
    }
  }
}

// All file I/O runs inside the mount namespace. Use openat relative to pinned
// directories, no following links and no truncation before checking the inode.
const fileProgram = `
import os, sys, stat, base64
op, name, size = sys.argv[1:]
limit = int(size)
fd = os.open('/workspace', os.O_DIRECTORY | os.O_NOFOLLOW)
parts = name.split('/')
for part in parts[:-1]:
    if op == 'write':
        try: os.mkdir(part, 0o700, dir_fd=fd)
        except FileExistsError: pass
    child = os.open(part, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
    os.close(fd)
    fd = child
flags = (os.O_RDONLY if op == 'read' else os.O_WRONLY | os.O_CREAT) | os.O_NOFOLLOW | os.O_NONBLOCK
with os.fdopen(os.open(parts[-1], flags, 0o600, dir_fd=fd), 'rb' if op == 'read' else 'wb') as f:
    info = os.fstat(f.fileno())
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1: raise ValueError('unsafe file')
    if op == 'read':
        data = f.read(limit + 1)
        if len(data) > limit: raise ValueError('size limit')
        sys.stdout.buffer.write(base64.b64encode(data))
    else:
        data = sys.stdin.buffer.read(limit + 1)
        if len(data) > limit: raise ValueError('size limit')
        f.truncate(0)
        f.write(data)
`
export class DockerSandboxProvider implements SandboxProvider {
  readonly kind = 'docker'
  private readonly run: CommandRunner
  private standby?: { pool: Standby<SandboxHandle>; proxyUrl: string }
  private readonly sessions = new Map<SandboxHandle, string>()
  private readonly closing = new Map<SandboxHandle, Promise<void>>()
  constructor(private readonly options: DockerSandboxOptions = {}) { this.run = options.commandRunner ?? runCommand }

  private invoke(args: readonly string[], options: CommandOptions = {}) {
    // The CLI inherits only host connection settings and the explicitly validated sandbox environment.
    const env = { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME ?? '', ...options.env }
    return this.run('docker', args, { ...options, env })
  }

  async prewarm(capacity: number, proxyUrl: string) {
    boundedInteger(capacity, 8, 'warm pool capacity')
    if (this.standby || !this.options.ephemeralWorkspace || this.options.readOnlyWorkspace ||
        this.options.internalProxyNetwork !== undefined || !this.options.image?.match(/@sha256:[0-9a-f]{64}$/))
      throw new SandboxSecurityError('Prewarming requires a pinned, disposable, offline sandbox')
    const env = sandboxEnvironment({ DEVFLOW_PROXY_URL: proxyUrl })
    const pool = new Standby<SandboxHandle>(capacity, 300_000,
      () => this.launch('/workspace', env, 'warm'), handle => this.release(handle))
    this.standby = { pool, proxyUrl }
    try { await pool.fill() }
    catch (error) { await pool.close(); throw error }
  }

  async closePool() { await this.standby?.pool.close() }

  async acquire(options: SandboxAcquireOptions): Promise<SandboxHandle> {
    options.signal?.throwIfAborted()
    const root = await realpath(options.workspacePath)
    checkWorkspace(root)
    if (!(await lstat(root)).isDirectory()) throw new SandboxSecurityError('Workspace directory required')
    await inspectWorkspace(root, this.options.ephemeralWorkspace)
    options.signal?.throwIfAborted()
    const env = sandboxEnvironment(options.env)
    if (this.standby && Object.keys(env).length === 1 && env.DEVFLOW_PROXY_URL === this.standby.proxyUrl) {
      const handle = this.standby.pool.take()
      if (handle) {
        let handedOff = false
        try {
          const ready = await this.invoke(['inspect', '--format', '{{.State.Running}}', handle.id], { timeoutMs: 2000 })
          options.signal?.throwIfAborted()
          if (ready.exitCode === 0 && !ready.timedOut && !ready.truncated && ready.stdout.trim() === 'true') {
            handedOff = true
            return handle
          }
        } finally { if (!handedOff) await this.release(handle) }
      }
    }
    return this.launch(root, env, 'cold', options.signal)
  }

  private async launch(root: string, env: Record<string, string>, startMode: 'cold' | 'warm', signal?: AbortSignal) {
    let network: string | undefined
    const name = this.options.internalProxyNetwork
    if (name !== undefined) {
      if (!validNetworkName(name)) throw new SandboxSecurityError('Unsafe sandbox network')
      const result = await this.invoke(['network', 'inspect', name])
      if (result.exitCode !== 0 || result.timedOut || result.truncated) throw new SandboxSecurityError('Cannot verify network')
      const [info] = JSON.parse(result.stdout)
      if (info?.Name !== name || info.Internal !== true || info.Driver !== 'bridge') throw new SandboxSecurityError('Network must be an internal bridge')
      network = info.Id
    }
    const handle = { id: `devflow-${randomUUID()}`, startMode }
    const args = buildDockerRunArgs(this.options, handle.id, root, env, network)
    this.sessions.set(handle, handle.id)
    try {
      const result = await this.invoke(args, { env: env.DEVFLOW_RUN_TOKEN ? { DEVFLOW_RUN_TOKEN: env.DEVFLOW_RUN_TOKEN } : {}, ...(signal && { signal }) })
      if (result.exitCode !== 0 || result.timedOut) throw new Error('Sandbox acquisition failed')
      return handle
    } catch (error) {
      await this.release(handle)
      throw error
    }
  }

  private async execute(handle: SandboxHandle, argv: readonly string[], options: CommandOptions, readOnly = false) {
    const name = this.sessions.get(handle)
    if (!name || this.closing.has(handle)) throw new SandboxSecurityError('Inactive sandbox')
    if (!argv.length || argv.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw new SandboxSecurityError('Invalid command')
    try {
      const result = await this.invoke(['exec', ...(options.stdin ? ['-i'] : []), name, ...argv], options)
      // Keep the lease's workspace available for one bounded read retry.
      if (result.timedOut && !readOnly) await this.release(handle)
      return result
    } catch (error) {
      await this.release(handle)
      throw error
    }
  }
  exec(handle: SandboxHandle, request: SandboxExecRequest) {
    return this.execute(handle, request.argv, {
      ...(request.timeoutMs !== undefined && { timeoutMs: request.timeoutMs }),
      ...(request.maxOutputBytes !== undefined && { maxOutputBytes: request.maxOutputBytes }),
      ...(request.signal && { signal: request.signal }),
    }, request.readOnlyListing === true && request.argv.length === 1 && request.argv[0] === 'ls')
  }
  private async file(handle: SandboxHandle, op: string, input: string, limit: number, data?: Buffer) {
    const result = await this.execute(handle, ['/usr/local/bin/python3', '-I', '-S', '-c', fileProgram, op,
      safeRelativePath(input), String(limit)], { maxOutputBytes: Math.ceil(limit / 3) * 4 + 1024, ...(data && { stdin: data }) }, op === 'read')
    if (result.timedOut || result.exitCode === null) throw new SandboxDeliveryError(result.timedOut ? 'timed_out' : 'unknown_delivery')
    if (result.exitCode !== 0 || result.truncated) throw new SandboxSecurityError('Sandbox file operation failed')
    return Buffer.from(result.stdout, 'base64')
  }
  async readFile(handle: SandboxHandle, input: string, options?: SandboxFileOptions) {
    const data = await this.file(handle, 'read', input, fileLimit(options))
    return options?.encoding === 'buffer' ? data : data.toString()
  }
  async writeFile(handle: SandboxHandle, input: string, content: string | Buffer, options?: SandboxFileOptions) {
    if (this.options.readOnlyWorkspace) throw new SandboxSecurityError('Read-only workspace')
    const limit = fileLimit(options)
    const data = Buffer.from(content)
    if (data.length > limit) throw new SandboxSecurityError('File too large')
    await this.file(handle, 'write', input, limit, data)
  }
  /** Read kernel counters before removal, never an estimate derived from task output. */
  async measure(handle: SandboxHandle) {
    const name = this.sessions.get(handle)
    if (!name || this.closing.has(handle)) return null
    try {
      const result = await this.invoke(['exec', name, '/usr/local/bin/python3', '-I', '-S', '-c',
        "cpu=dict(row.split() for row in open('/sys/fs/cgroup/cpu.stat')); print(int(cpu['usage_usec']), int(open('/sys/fs/cgroup/memory.peak').read()))"],
        { timeoutMs: 2000, maxOutputBytes: 512 })
      if (result.exitCode !== 0 || result.timedOut || result.truncated || !/^\d+ \d+\n$/.test(result.stdout)) return null
      const [cpuUsec, memoryPeakBytes] = result.stdout.trim().split(' ').map(Number)
      if (!Number.isSafeInteger(cpuUsec) || !Number.isSafeInteger(memoryPeakBytes)) return null
      return { cpuUsec: cpuUsec!, memoryPeakBytes: memoryPeakBytes! }
    } catch { return null }
  }
  async release(handle: SandboxHandle): Promise<void> {
    const name = this.sessions.get(handle)
    if (!name) return
    const pending = this.closing.get(handle)
    if (pending) return pending
    const cleanup = this.invoke(['rm', '-f', name]).then(result => {
      if (result.timedOut || (result.exitCode !== 0 && !result.stderr.includes('No such container'))) throw new Error('Sandbox removal failed')
      this.sessions.delete(handle)
    }).finally(() => this.closing.delete(handle))
    this.closing.set(handle, cleanup)
    return cleanup
  }
}
