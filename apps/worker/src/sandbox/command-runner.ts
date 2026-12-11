import { spawn } from 'node:child_process'
import { boundedInteger, boundedOutput, type SandboxExecResult } from './sandbox-provider'

export interface CommandOptions {
  timeoutMs?: number
  maxOutputBytes?: number
  signal?: AbortSignal
  cwd?: string
  env?: Record<string, string>
  stdin?: Buffer
}
export type CommandRunner = (file: string, args: readonly string[], options: CommandOptions) => Promise<SandboxExecResult>
export const runCommand: CommandRunner = async (file, args, options) => {
  options.signal?.throwIfAborted()
  const timeout = boundedInteger(options.timeoutMs ?? 30_000, 3_600_000, 'timeout')
  const output = boundedOutput(boundedInteger(options.maxOutputBytes ?? 65_536, 32 * 1_048_576, 'output limit'))
  return new Promise((resolve, reject) => {
    const processGroup = process.platform !== 'win32'
    const child = spawn(file, args, {
      cwd: options.cwd, env: options.env ?? {}, stdio: 'pipe', shell: false, detached: processGroup,
    })
    const kill = (signal: NodeJS.Signals) => {
      if (!processGroup || !child.pid) { child.kill(signal); return }
      try { process.kill(-child.pid, signal) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(signal) }
    }
    let timedOut = false
    let escalation: ReturnType<typeof setTimeout> | undefined
    const terminate = () => {
      if (escalation) return
      kill('SIGTERM')
      escalation = setTimeout(() => {
        kill('SIGKILL')
        // A detached descendant must not hold the CLI's captured pipes open.
        child.stdout.destroy()
        child.stderr.destroy()
        child.stdin.destroy()
      }, 200)
    }
    const timer = setTimeout(() => { timedOut = true; terminate() }, timeout)
    const clear = () => {
      clearTimeout(timer)
      clearTimeout(escalation)
      options.signal?.removeEventListener('abort', terminate)
    }
    options.signal?.addEventListener('abort', terminate, { once: true })
    child.stdout.on('data', chunk => output.add('stdout', chunk))
    child.stderr.on('data', chunk => output.add('stderr', chunk))
    child.stdin.on('error', () => { /* A child may exit before consuming stdin. */ })
    child.stdin.end(options.stdin)
    child.once('error', error => { clear(); reject(error) })
    child.once('close', exitCode => {
      clear()
      if (options.signal?.aborted) reject(options.signal.reason)
      else resolve({ ...output.result(), exitCode, timedOut })
    })
  })
}
