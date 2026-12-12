import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, open, readFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import { DEFAULT_READ_THRESHOLDS, DEFAULT_TOOL_MESSAGE_BYTES, DEFAULT_TOOL_OFFLOAD_BYTES, type ToolResultOffloadConfig, type ToolResultOffloadOutcome } from '@ai-devflow/shared'

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const namespace = '.devflow-output'
const referencePattern = /^\.devflow-output\/([a-f0-9]{64})\/([a-f0-9]{64})\.txt$/u

/** A virtual path scoped to the authenticated session; never resolve an arbitrary model path. */
export function persistedOutputFile(storageDir: string, sessionId: string, reference: string) {
  const parts = referencePattern.exec(reference)
  if (!parts || parts[1] !== hash(sessionId)) throw new Error('Invalid persisted output reference')
  return path.join(storageDir, namespace, parts[1], parts[2] + '.txt')
}
export function isPersistedOutputPath(reference: string) { return reference.startsWith(namespace + '/') }
export function persistedOutputTag(content: string) {
  const match = /<persisted-output path="\.devflow-output\/[a-f0-9]{64}\/[a-f0-9]{64}\.txt" bytes="\d+" sha256="[a-f0-9]{64}" \/>$/u
  if (content.startsWith('{"historyTool":')) {
    try {
      const ref: unknown = JSON.parse(content).persistedOutput
      if (typeof ref === 'string') return ref.match(match)?.[0]
    } catch { /* A tool can return arbitrary text. */ }
  }
  return content.match(match)?.[0]
}

type Output = Omit<ToolResultOffloadOutcome, 'ref'>
function preview(output: Output, sessionId: string, limit: number): ToolResultOffloadOutcome {
  const bytes = Buffer.from(output.content)
  const ref = { path: `${namespace}/${hash(sessionId)}/${hash(output.toolCallId)}.txt`, bytes: bytes.length, sha256: hash(bytes),
    lines: output.content ? output.content.split('\n').length - Number(output.content.endsWith('\n')) : 0 }
  const edge = Math.min(Math.floor(bytes.length / 2), Math.floor(limit / 2))
  let head = edge, tail = bytes.length - edge
  while (head && (bytes[head]! & 0xc0) === 0x80) head--
  while (tail < bytes.length && (bytes[tail]! & 0xc0) === 0x80) tail++
  const tag = `<persisted-output path="${ref.path}" bytes="${ref.bytes}" sha256="${ref.sha256}" />`
  return { ...output, ref, content: `${bytes.toString('utf8', 0, head)}\n…\n${bytes.toString('utf8', tail)}\n${tag}` }
}
async function persist(file: string, content: string) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = file + '.' + randomUUID()
  const handle = await open(temp, 'wx', 0o600)
  try {
    try { await handle.writeFile(content) } finally { await handle.close() }
    try { await link(temp, file) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (!(await readFile(file)).equals(Buffer.from(content))) throw new Error('Conflicting persisted tool output')
    }
  } finally { await unlink(temp) }
}
export async function offloadToolResults(sessionId: string, outputs: readonly Output[], config: ToolResultOffloadConfig): Promise<ToolResultOffloadOutcome[]> {
  const thresholds: Readonly<Record<string, number>> = { ...DEFAULT_READ_THRESHOLDS, ...config.thresholds }
  const defaultLimit = config.perToolBytes ?? DEFAULT_TOOL_OFFLOAD_BYTES, cap = config.aggregateBytes ?? DEFAULT_TOOL_MESSAGE_BYTES
  const previewLimit = config.previewBytes ?? 1024
  for (const limit of [defaultLimit, cap, previewLimit, ...Object.values(thresholds)]) {
    if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 0)) throw new RangeError('Invalid byte limit')
  }
  const result: ToolResultOffloadOutcome[] = [...outputs]
  const eligible = outputs.map((output, index) => ({ output, index, size: Buffer.byteLength(output.content),
    limit: Object.hasOwn(thresholds, output.name) ? thresholds[output.name]! : defaultLimit }))
  let total = eligible.reduce((sum, item) => sum + item.size, 0)
  // Mandatory per-tool replacements first, then largest remaining results, with stable ties.
  eligible.sort((a, b) => Number(b.size > b.limit) - Number(a.size > a.limit) || b.size - a.size || a.index - b.index)
  for (const { output, index, size, limit } of eligible) {
    if (limit === Infinity || (size <= limit && total <= cap)) continue
    let replacement = preview(output, sessionId, previewLimit)
    const available = cap - (total - size)
    if (Buffer.byteLength(replacement.content) > available) {
      const minimal = preview(output, sessionId, 0)
      // Leave a byte at each end when possible. A reference and opted-out results form the irreducible floor.
      const room = Math.max(2, available - Buffer.byteLength(minimal.content))
      replacement = preview(output, sessionId, Math.min(previewLimit, room))
    }
    const saved = size - Buffer.byteLength(replacement.content)
    if (saved <= 0 && size <= limit) continue
    await persist(persistedOutputFile(config.storageDir, sessionId, replacement.ref!.path), output.content)
    result[index] = replacement
    total -= saved
  }
  return result
}
