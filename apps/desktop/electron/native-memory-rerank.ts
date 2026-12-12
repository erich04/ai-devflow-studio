import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { MemoryReranker, RerankStrategy } from './project-memory-rerank'

/** Pick once at desktop startup, never from model or tool input. */
export function desktopMemoryReranker(mainDirectory: string, mode?: string): RerankStrategy | undefined {
  if (mode === 'apple') return macMemoryReranker(mainDirectory)
  return mode === undefined || mode === 'lexical' ? 'lexical' : undefined
}

/** Only the helper bundled beside the Electron main entry is eligible. Bypass when both workers are busy. */
export function macMemoryReranker(mainDirectory: string): MemoryReranker | undefined {
  if (process.platform !== 'darwin') return undefined
  const helper = path.join(mainDirectory, 'native/memory-similarity')
  if (!path.isAbsolute(helper) || !existsSync(helper)) return undefined
  let active = 0
  return async (batches, signal) => {
    signal.throwIfAborted()
    if (active >= 2) return null
    active++
    try {
      return await new Promise<number[][] | null>((resolve, reject) => {
        const child = execFile(
          helper,
          [],
          {
            cwd: path.dirname(helper),
            env: { LANG: 'en_US.UTF-8' },
            signal,
            killSignal: 'SIGKILL',
            timeout: 400,
            encoding: 'utf8',
            maxBuffer: 8192,
          },
          (error, out) => {
            if (error) {
              reject(error)
              return
            }
            try {
              resolve(JSON.parse(out))
            } catch {
              reject(new Error('Invalid memory similarity response'))
            }
          },
        )
        // EPIPE is possible during cancellation. execFile owns completion and rejects on child exit.
        child.stdin?.on('error', () => child.kill('SIGKILL'))
        child.stdin?.end(JSON.stringify(batches))
      })
    } finally {
      active--
    }
  }
}
