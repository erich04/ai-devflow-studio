import { createHash } from 'node:crypto'
import { redactSensitiveText, type NativeToolMessage } from '@ai-devflow/shared'

// Offsets are UTF-16 indices for compatibility with stored cursors. A page
// never ends inside a pair. Even a one-character page makes forward progress.
export function archivedTextPage(original: string, offset: number, limit: number) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 18000) return
  const text = redactSensitiveText(original).value
  const insidePair = (index: number) => index > 0 && index < text.length &&
    /[\ud800-\udbff]/u.test(text[index - 1]!) && /[\udc00-\udfff]/u.test(text[index]!)
  if (offset > text.length || insidePair(offset)) return
  let end = Math.min(text.length, offset + limit)
  if (insidePair(end)) end += limit === 1 ? 1 : -1
  return { sourceDigest: createHash('sha256').update(text).digest('hex'),
    offset, endOffset: end, total: text.length, content: text.slice(offset, end), nextOffset: end < text.length ? end : null }
}

/** Read only what was visible in the original tool reply. Never load a different
 * conversation, a private verification record or an assistant's reasoning. */
export function archivedToolResult(messages: readonly NativeToolMessage[], id: unknown, offset: number, limit: number) {
  if (typeof id !== 'string' || !id || id.length > 160) return
  let found: string | undefined
  for (const message of messages) {
    if (message.role !== 'tool' || message.tool_call_id !== id) continue
    if (found !== undefined) return // ambiguous imported history
    found = message.content
  }
  if (found === undefined) return
  const page = archivedTextPage(found, offset, limit)
  return page && { toolCallId: id, ...page }
}
