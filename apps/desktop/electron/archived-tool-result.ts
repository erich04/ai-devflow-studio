import { createHash } from 'node:crypto'
import { isArchiveNeedle, redactSensitiveText, type NativeToolMessage } from '@ai-devflow/shared'

// Offsets are UTF-16 indices for compatibility with stored cursors. A page
// never ends inside a pair. Even a one-character page makes forward progress.
export function archivedTextPage(original: string, offset: number, limit: number, needle?: unknown) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 18000) return
  const text = redactSensitiveText(original).value
  const insidePair = (index: number) => index > 0 && index < text.length &&
    /[\ud800-\udbff]/u.test(text[index - 1]!) && /[\udc00-\udfff]/u.test(text[index]!)
  if (offset > text.length || insidePair(offset)) return
  const sourceDigest = createHash('sha256').update(text).digest('hex')
  let match: { matchOffset: number; nextMatchOffset: number | null } | undefined
  if (needle !== undefined) {
    if (!isArchiveNeedle(needle, limit)) return
    // Offsets, the digest and the search index all refer to the same redacted
    // string. Literal search only. Never query the host's filesystem or a regex.
    const index = text.indexOf(needle, offset)
    if (index < 0) return { sourceDigest, offset, endOffset:offset, total:text.length, content:'',
      matchOffset:null, nextMatchOffset:null, nextOffset:null }
    const next = text.indexOf(needle, index + 1)
    match = { matchOffset:index, nextMatchOffset:next < 0 ? null : next }
    offset = Math.max(offset, index - Math.floor((limit - needle.length) / 3))
    if (insidePair(offset)) offset++
  }
  let end = Math.min(text.length, offset + limit)
  if (insidePair(end)) end += limit === 1 ? 1 : -1
  return { sourceDigest, ...match,
    offset, endOffset: end, total: text.length, content: text.slice(offset, end), nextOffset: end < text.length ? end : null }
}

/** Read only what was visible in the original tool reply. Never load a different
 * conversation, a private verification record or an assistant's reasoning. */
export function archivedToolResult(messages: readonly NativeToolMessage[], id: unknown, offset: number, limit: number, needle?: unknown) {
  if (typeof id !== 'string' || !id || id.length > 160) return
  let found: string | undefined
  for (const message of messages) {
    if (message.role !== 'tool' || message.tool_call_id !== id) continue
    if (found !== undefined) return // ambiguous imported history
    found = message.content
  }
  if (found === undefined) return
  const page = archivedTextPage(found, offset, limit, needle)
  return page && { toolCallId: id, ...page }
}
