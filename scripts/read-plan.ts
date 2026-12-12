import { constants } from 'node:fs'
import { open } from 'node:fs/promises'

export async function readPlan(filename: string, max = 256 * 1024): Promise<unknown> {
  const file = await open(filename, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    if (!info.isFile() || !info.size || info.size > max) throw new Error('Expected a bounded plan file')
    const bytes = Buffer.alloc(info.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== info.size) throw new Error('Plan changed during read')
    try { return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes.subarray(0, offset))) }
    catch { throw new Error('Invalid plan JSON') }
  } finally { await file.close() }
}
