import { createHash } from 'node:crypto'
import { redactSensitiveText, type NativeToolMessage } from '@ai-devflow/shared'

/** Read only what was visible in the original tool reply. Never load a different
 * conversation, a private verification record or an assistant's reasoning. */
export function archivedToolResult(messages: readonly NativeToolMessage[], id: unknown, offset: number, limit: number) {
  if (typeof id !== 'string' || !id || id.length > 160 || !Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 18000) return
  let found: string | undefined
  for (const message of messages) {
    if (message.role !== 'tool' || message.tool_call_id !== id) continue
    if (found !== undefined) return // ambiguous imported history
    found = message.content
  }
  if (found === undefined) return
  // Redact before pagination, so an offset cannot expose a fragment of a secret.
  const text = redactSensitiveText(found).value
  const end = Math.min(text.length, offset + limit)
  return { toolCallId: id, sourceDigest: createHash('sha256').update(text).digest('hex'),
    offset, total: text.length, content: text.slice(offset, end), nextOffset: end < text.length ? end : null }
}
