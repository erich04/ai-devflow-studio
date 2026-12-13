import type { OpencodeMessage } from './opencode-http-adapter.js'

type Info = Record<string, unknown>

function isRecord(value: unknown): value is Info {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function eligible(info: Info, session: string, provider: string, model: string) {
  return (
    info.role === 'assistant' &&
    typeof info.id === 'string' &&
    info.id.trim().length > 0 &&
    info.providerID === provider &&
    info.modelID === model &&
    (info.sessionID === undefined || info.sessionID === session) &&
    info.error === undefined &&
    info.summary !== true
  )
}

function visibleText(message: OpencodeMessage): string | null {
  if (!Array.isArray(message.parts)) return null
  const parts = message.parts
  let text = ''
  for (const part of parts) {
    if (!isRecord(part)) continue
    if (part.ignored === true || part.synthetic === true) continue
    if (part.type !== 'text') continue
    if (typeof part.text !== 'string') return null
    text += part.text
  }
  return text
}

function parseAnswer(text: string): Record<string, unknown> | null {
  const trimmed = text.trim()
  if (trimmed.length === 0) return null
  let body = trimmed
  if (body.startsWith('```')) {
    const match = /^```json[ \t]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(body)
    if (!match?.[1]) return null
    body = match[1].trim()
  }
  if (!body.startsWith('{') || !body.endsWith('}')) return null
  try {
    const value: unknown = JSON.parse(body)
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

/** A short POST response may precede a persisted final text part. Only the
 * current owned turn is eligible. Never walk back to an earlier answer. */
export function finalAnswer(
  post: OpencodeMessage,
  history: readonly OpencodeMessage[],
  session: string,
  provider: string,
  model: string,
): Record<string, unknown> | null {
  const { info } = post
  if (!eligible(info, session, provider, model)) return null
  const text = visibleText(post)
  if (text === null || (info.finish !== undefined && info.finish !== 'stop' && info.finish !== 'tool-calls'))
    return null
  if (text.trim()) return info.finish === 'tool-calls' ? null : parseAnswer(text)
  if (typeof info.parentID !== 'string' || !info.parentID.trim()) return null
  const anchor = history.findIndex((m) => m.info?.id === info.id)
  if (anchor < 0 || history.slice(anchor + 1).some((m) => m.info?.id === info.id)) return null
  let last: OpencodeMessage | undefined
  for (const candidate of history.slice(anchor)) {
    const row = candidate.info
    if (
      !isRecord(row) ||
      !eligible(row, session, provider, model) ||
      row.parentID !== info.parentID ||
      row.sessionID !== session
    )
      return null
    last = candidate
  }
  if (
    !last ||
    last.info.finish !== 'stop' ||
    !isRecord(last.info.time) ||
    typeof last.info.time.completed !== 'number' ||
    !Number.isFinite(last.info.time.completed)
  )
    return null
  const recoveredText = visibleText(last)
  if (!recoveredText) return null
  return parseAnswer(recoveredText)
}
