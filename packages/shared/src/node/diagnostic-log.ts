import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { sanitizeDiagnosticRecord, type DiagnosticRecord } from '../diagnostics'

/** Owner-readable bounded history, separate from business/audit storage. */
export function createDiagnosticLog(filePath: string) {
  let queue = Promise.resolve()
  async function read(): Promise<DiagnosticRecord[]> {
    try {
      if ((await stat(filePath)).size > 4_000_000) throw new Error('Diagnostic history is too large')
      const data: unknown = JSON.parse(await readFile(filePath, 'utf8'))
      if (!Array.isArray(data)) return []
      return data.slice(-1000).flatMap((item) => { try { return [sanitizeDiagnosticRecord(item)] } catch { return [] } })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw new Error('Diagnostic history is unavailable')
    }
  }
  function appendBatch(batch: readonly DiagnosticRecord[]) {
    const safe = batch.map(record => sanitizeDiagnosticRecord(record))
    const task = queue.then(async () => {
      const records = new Map<string, DiagnosticRecord>()
      for (const item of [...await read(), ...safe]) {
        const key = item.source + ':' + item.id
        records.delete(key)
        records.set(key, item)
      }
      const next = [...records.values()].slice(-1000)
      await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
      const temporary = `${filePath}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, JSON.stringify(next), { mode: 0o600 })
        await rename(temporary, filePath)
      } finally { await rm(temporary, { force: true }).catch(() => {}) }
    })
    queue = task.catch(() => {})
    return task
  }
  return {
    async list() { await queue; return read() },
    appendBatch,
    append(record: DiagnosticRecord) { return appendBatch([record]) },
    flush() { return queue },
  }
}
