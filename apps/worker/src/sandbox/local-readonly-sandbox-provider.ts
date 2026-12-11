import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath, type FileHandle } from 'node:fs/promises'
import { runCommand, type CommandRunner } from './command-runner'
import { fileLimit, openWorkspaceFile, sandboxEnvironment, SandboxReadOnlyError, SandboxSecurityError,
  type SandboxAcquireOptions, type SandboxExecRequest, type SandboxFileOptions, type SandboxHandle, type SandboxProvider } from './sandbox-provider'

export class LocalReadOnlySandboxProvider implements SandboxProvider {
  readonly kind = 'local_readonly'
  private readonly sessions = new Map<SandboxHandle, { root: string; dir: FileHandle }>()
  constructor(private readonly run: CommandRunner = runCommand) {}

  async acquire(options: SandboxAcquireOptions) {
    options.signal?.throwIfAborted()
    sandboxEnvironment(options.env)
    const root = await realpath(options.workspacePath)
    const dir = await open(root, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY)
    const handle = { id: randomUUID() }
    this.sessions.set(handle, { root, dir })
    return handle
  }
  private session(handle: SandboxHandle) {
    const session = this.sessions.get(handle)
    if (!session) throw new SandboxSecurityError('Inactive sandbox')
    return session
  }
  async exec(handle: SandboxHandle, command: SandboxExecRequest) {
    const { root } = this.session(handle)
    const [name] = command.argv
    if (command.argv.length !== 1 || (name !== 'pwd' && name !== 'ls')) {
      throw new SandboxReadOnlyError('Only pwd and ls without arguments are supported')
    }
    return this.run(`/bin/${name}`, [], { ...command, cwd: root, env: { LANG: 'C' } })
  }
  async readFile(handle: SandboxHandle, input: string, options?: SandboxFileOptions) {
    const { root, dir } = this.session(handle)
    const limit = fileLimit(options)
    const file = await openWorkspaceFile(root, dir, input)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size > limit || stat.nlink !== 1) throw new SandboxSecurityError('Unsafe workspace file')
      const data = Buffer.alloc(Math.min(stat.size + 1, limit + 1))
      const { bytesRead } = await file.read(data)
      if (bytesRead > limit || bytesRead !== stat.size) throw new SandboxSecurityError('Workspace file changed')
      const content = data.subarray(0, bytesRead)
      return options?.encoding === 'buffer' ? content : content.toString()
    } finally { await file.close() }
  }
  async writeFile(_handle: SandboxHandle, _path: string, _content: string | Buffer, _options?: SandboxFileOptions): Promise<void> {
    throw new SandboxReadOnlyError('Workspace is read-only')
  }
  async release(handle: SandboxHandle) {
    const session = this.sessions.get(handle)
    this.sessions.delete(handle)
    await session?.dir.close()
  }
}
