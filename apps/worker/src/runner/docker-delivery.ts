import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DockerSandboxProvider } from '../sandbox/docker-sandbox-provider'
import { serviceObservation, type ServiceBrowser } from './service-probe'
import { draftServiceAcceptance, type ServiceProposer } from './service-drafting'
import { DeliveryError, type Binding, type RunExample, prepareDelivery } from './verified-delivery'
import type { TaskExecutionContext } from './job-runner'

// This directory is built only from validated, frozen text blobs. The candidate never
// sees the verification root. Each case gets a fresh process, filesystem and tmpfs.
export function dockerDelivery(root: string, workspaceRoot: string, image?: string, browser?: ServiceBrowser, instanceId?:string) {
  const verifier = new DockerSandboxProvider({ readOnlyWorkspace: true, ...(image && { image }), ...(instanceId&&{instanceId}) })
  return (
    ctx: Pick<TaskExecutionContext, 'signal' | 'timeoutMs' | 'recordContainer'|'trace'> & { job: Binding },
    digest: string,
  ) => {
    return prepareDelivery(root, ctx.job, digest, snapshotRunner(verifier, ctx, workspaceRoot, browser))
  }
}

export function draftDockerService(
  input: unknown,
  options: { workspaceRoot: string; image: string; browser: ServiceBrowser; signal: AbortSignal },
  suggest?: ServiceProposer,
) {
  const { workspaceRoot, image, browser, signal } = options
  signal.throwIfAborted()
  if (!/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/iu.test(image))
    throw new Error('Choose a digest-pinned Python image')
  const verifier = new DockerSandboxProvider({ readOnlyWorkspace: true, image })
  const run = snapshotRunner(verifier, { signal, timeoutMs: 10_000 }, workspaceRoot, browser)
  return draftServiceAcceptance(input, run, suggest)
}

function snapshotRunner(
  verifier: DockerSandboxProvider,
  ctx: Pick<TaskExecutionContext, 'signal' | 'timeoutMs' | 'recordContainer'|'trace'>,
  workspaceRoot: string,
  browser?: ServiceBrowser,
): RunExample {
  const { signal } = ctx
  return async (files, entry, argv, probe) => {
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
        for (const part of name.split('/').slice(0, -1)) {
          parentDir = path.join(parentDir, part)
          await mkdir(parentDir, { recursive: true })
          await chmod(parentDir, 0o755)
        }
        await writeFile(file, content, { flag: 'wx' })
        await chmod(file, 0o444)
      }
      const runVerifier = async (args: string[]) => {
        const handle = await verifier.acquire({ workspacePath: dir, signal })
        try {
          return await verifier.exec(handle, {
            argv: args,
            signal,
            timeoutMs: Math.min(ctx.timeoutMs, 10_000),
            maxOutputBytes: probe ? 131_072 : 16_384,
          })
        } finally {
          try {
            ctx.recordContainer?.(await verifier.measure(handle))
          } finally {
            await verifier.release(handle)
          }
        }
      }
      const launch = (args:string[]) => ctx.trace
        ? ctx.trace.step('verify_container',()=>runVerifier(args),r=>!r.timedOut && r.exitCode===0)
        : runVerifier(args)
      if (probe) return await serviceObservation(files, entry, probe, launch, signal, browser)
      return await launch([
        '/usr/local/bin/python3',
        '-I',
        '-S',
        '-B',
        '-c',
        'import runpy,sys,os; sys.argv.pop(0); sys.path[:0]=[os.path.dirname(os.path.abspath(sys.argv[0])),os.getcwd()]; runpy.run_path(sys.argv[0], run_name="__main__")',
        entry,
        ...argv,
      ])
    } catch {
      signal.throwIfAborted()
      throw new DeliveryError('VERIFIER_ERROR', 'Isolated verification unavailable')
    } finally {
      await rm(parent, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}
