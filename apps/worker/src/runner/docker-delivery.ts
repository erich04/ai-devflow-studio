import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DockerSandboxProvider } from '../sandbox/docker-sandbox-provider'
import { DeliveryError, type FileSet, prepareDelivery } from './verified-delivery'
import type { TaskExecutionContext } from './job-runner'

// This directory is built only from validated, frozen text blobs. The candidate never
// sees the verification root. Each case gets a fresh process, filesystem and tmpfs.
export function dockerDelivery(root: string, workspaceRoot: string, image?: string) {
  const verifier = new DockerSandboxProvider({ readOnlyWorkspace: true, ...(image && { image }) })
  return (ctx: TaskExecutionContext, digest: string) => {
    const { signal } = ctx
    return prepareDelivery(root, ctx.job, digest, async (files: FileSet, entry, argv) => {
      signal.throwIfAborted()
      const parent = await mkdtemp(path.join(workspaceRoot, 'verify-'))
      try {
        const dir = path.join(parent, 'snapshot')
        await mkdir(dir)
        await chmod(dir, 0o755)
        for (const [name, content] of Object.entries(files)) {
          const file = path.join(dir, name)
          // Keep parent directories traversable for the verifier's unprivileged UID
          // even when the worker process has a restrictive umask.
          let parentDir = dir
          for (const part of name.split('/').slice(0,-1)) {
            parentDir = path.join(parentDir, part)
            await mkdir(parentDir, { recursive:true })
            await chmod(parentDir, 0o755)
          }
          await writeFile(file, content, { flag: 'wx' })
          await chmod(file, 0o444)
        }
        const handle = await verifier.acquire({ workspacePath: dir, signal })
        try {
          return await verifier.exec(handle, {
            argv: ['/usr/local/bin/python3', '-I', '-S', '-B', '-c',
              'import runpy,sys,os; sys.argv.pop(0); sys.path[:0]=[os.path.dirname(os.path.abspath(sys.argv[0])),os.getcwd()]; runpy.run_path(sys.argv[0], run_name="__main__")',
              entry, ...argv],
            signal, timeoutMs: Math.min(ctx.timeoutMs, 10_000), maxOutputBytes: 16_384,
          })
        } finally {
          try { ctx.recordContainer?.(await verifier.measure(handle)) }
          finally { await verifier.release(handle) }
        }
      } catch {
        signal.throwIfAborted()
        throw new DeliveryError('VERIFIER_ERROR', 'Isolated verification unavailable')
      } finally { await rm(parent, { recursive: true, force: true, maxRetries: 3 }) }
    })
  }
}
