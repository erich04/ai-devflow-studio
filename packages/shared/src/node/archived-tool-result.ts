import { createHash } from 'node:crypto'
import { redactSensitiveText } from '../redaction'
import { isArchiveNeedle, type NativeToolMessage } from '../native-readonly-tools'

type ArchiveExcerpt = { offset: number; endOffset: number; content: string }
type ArchivePage = ArchiveExcerpt & {
  sourceDigest: string
  total: number
  nextOffset: number | null
  matchOffset?: number | null
  nextMatchOffset?: number | null
  moreMatches?: (ArchiveExcerpt & { matchOffset: number })[]
}

// Offsets are UTF-16 indices for compatibility with stored cursors. A page
// never ends inside a pair. Even a one-character page makes forward progress.
export function archivedTextPage(original: string, offset: number, limit: number, needle?: unknown): ArchivePage | undefined {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 18000) return
  const text = redactSensitiveText(original).value
  const insidePair = (index: number) => index > 0 && index < text.length &&
    /[\ud800-\udbff]/u.test(text[index - 1]!) && /[\udc00-\udfff]/u.test(text[index]!)
  if (offset > text.length || insidePair(offset)) return
  const sourceDigest = createHash('sha256').update(text).digest('hex')
  const page = (start: number, size: number) => {
    let end = Math.min(text.length, start + size)
    if (insidePair(end)) end += size === 1 ? 1 : -1
    return { offset:start, endOffset:end, content:text.slice(start, end) }
  }
  const base = { sourceDigest, total:text.length }
  if (needle === undefined) {
    const full = page(offset, limit)
    return { ...base, ...full, nextOffset:full.endOffset < text.length ? full.endOffset : null }
  }
  if (!isArchiveNeedle(needle, limit)) return
  // Offsets, digest and literal matches refer to the same redacted string.
  // A cursor advances past all fully displayed matches, including overlaps.
  let index = text.indexOf(needle, offset)
  if (index < 0) return { ...base, offset, endOffset:offset, content:'',
    matchOffset:null, nextMatchOffset:null, nextOffset:null }
  const windows: (ReturnType<typeof page> & { matchOffset:number })[] = []
  // Share the caller's character budget, reserving at least 160 characters
  // per additional excerpt. A lone hit can use the whole page.
  const slots = text.indexOf(needle, index + 1) < 0 ? 1 : Math.max(1, Math.min(3, Math.floor(limit / 160)))
  const size = Math.floor(limit / slots)
  while (index >= 0 && windows.length < slots) {
    let start = Math.max(offset, index - Math.floor((size - needle.length) / 3))
    if (insidePair(start)) start++
    const excerpt = { ...page(start, size), matchOffset:index }
    windows.push(excerpt)
    offset = excerpt.endOffset - needle.length + 1
    index = text.indexOf(needle, offset)
  }
  const first = windows[0]!
  return { ...base, ...first, ...(windows.length > 1 && { moreMatches:windows.slice(1) }),
    nextMatchOffset:index < 0 ? null : index, nextOffset:first.endOffset < text.length ? first.endOffset : null }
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

/** A model summary and an archive page both see the original public message.
 * Decode individual fields before escaping them as JSON, never pull data back
 * out of private receipts, and omit reasoning instead of quoting it as user text. */
export function publicHistoryMessage(message: NativeToolMessage): NativeToolMessage {
  const redact = (text: string) => redactSensitiveText(text).value
  if (message.role === 'user') return { role: message.role, content: redact(message.content) }
  if (message.role === 'tool') return { role: message.role, tool_call_id: message.tool_call_id, content: redact(message.content) }
  return {
    role: message.role, content: message.content === null ? null : redact(message.content),
    ...(message.tool_calls && { tool_calls: message.tool_calls.map(call => ({
      id: call.id, type: call.type, function: { name: call.function.name, arguments: redact(call.function.arguments) },
    })) }),
  }
}

export function archivedMessage(messages: readonly NativeToolMessage[], index: unknown, offset: number, limit: number, needle?: unknown) {
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) return
  const message = messages[index]
  if (!message) return
  if (message.role === 'tool') {
    const reply = archivedToolResult(messages, message.tool_call_id, offset, limit, needle)
    return reply && { messageIndex: index, role: message.role, ...reply }
  }
  const page = archivedTextPage(JSON.stringify(publicHistoryMessage(message)), offset, limit, needle)
  return page && { messageIndex: index, role: message.role, ...page }
}
