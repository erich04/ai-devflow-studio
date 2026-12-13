import { redactSensitiveText } from '../redaction'
import type { NativeToolMessage } from '../native-readonly-tools'
import type { CollapsedSpan } from '../context-engineering'
import { persistedOutputTag } from './persisted-output-tag'

// Never use tool text, provider reasoning, hidden summaries or command output to
// decide what merits additional space. Match exact code identifiers, not prose.
function requestedNames(messages: readonly NativeToolMessage[]) {
  const users = messages.filter(m => m.role === 'user')
  const names = new Set<string>()
  for (const m of [users.at(-1), users[0]]) {
    if (!m || m.role !== 'user' || m.content.length > 64 * 1024) continue
    let text = m.content.trim()
    if (text.startsWith('{')) {
      try {
        const request: unknown = JSON.parse(text)?.userRequest
        if (typeof request !== 'string') continue
        text = request
      } catch { continue }
    }
    for (const [name] of text.matchAll(/\b[a-zA-Z][a-zA-Z0-9_]{3,63}\b/gu)) {
      if (!/[a-z][A-Z]|[a-zA-Z0-9]_[a-zA-Z0-9]/u.test(name)) continue
      if (/(?:password|token|secret|privateKey|private_key|cookie|apiKey|api_key)/iu.test(name)) continue
      names.add(name)
      if (names.size === 8) return names
    }
  }
  return names
}

function sourcePage(raw: string) {
  if (persistedOutputTag(raw)) return
  if (!raw.trimStart().startsWith('{')) return { text: raw, start: undefined }
  try {
    const value = JSON.parse(raw)
    if (typeof value?.content === 'string') return {
      text: value.content as string,
      start: Number.isSafeInteger(value.startLine) && value.startLine > 0 && value.startLine <= 10_000_000
        ? value.startLine as number : undefined,
    }
  } catch { /* Skip incomplete file records. */ }
}

function sourceReference(raw: string, names: Set<string>, head: string) {
  const page = sourcePage(raw)
  if (!page || ![...names].some(name => page.text.includes(name))) return
  const safe = redactSensitiveText(page.text)
  if (safe.redacted || /-----BEGIN .*PRIVATE KEY-----/u.test(page.text)) return
  let match: { line?: number; text: string } | undefined
  const terms = new Set<string>()
  let duplicates = false, row = 0
  for (const line of safe.value.split('\n')) {
    const number = page.start === undefined ? undefined : page.start + row
    row++
    const hits = line.match(/\b[a-zA-Z][a-zA-Z0-9_]{3,63}\b/gu)?.filter(name => names.has(name))
    if (!hits?.length) continue
    for (const term of hits) terms.add(term)
    if (match) { duplicates = true; continue }
    const text = line.trim()
    // An ambiguous definition, clipped suffix or very long line requires reading the original.
    if (!text || Buffer.byteLength(text) > 240 || /[\u0000-\u0008\u000b-\u001f]/u.test(text)) return
    match = { ...(number === undefined ? {} : { line: number }), text }
  }
  // Reuse only a literal already supplied by the user. Ambiguity cannot
  // promote any matching value. Different terms require reading the page.
  if (duplicates) return terms.size === 1 ? { needle:[...terms][0]! } : undefined
  if (match && !head.includes(match.text) && !head.includes(JSON.stringify(match.text).slice(1, -1))) return match
}

/** Run only over already validated spans. Look at the most recent files first,
 * charge a bounded scan per boundary, and keep the original digest and read ID. */
export function sourceLinePicker(messages: readonly NativeToolMessage[]) {
  const names = requestedNames(messages)
  let remaining = 2 * 1024 * 1024
  return (span: CollapsedSpan) => {
    if (!names.size || remaining <= 0) return
    const assistant = messages[span.start]
    if (assistant?.role !== 'assistant') return
    const files = new Set(assistant.tool_calls?.filter(c =>
      ['read_file', 'repo_read', 'workspace_read'].includes(c.function.name)).map(c => c.id))
    if (!files.size) return
    for (let i = span.end - 1; i > span.start; i--) {
      const result = messages[i]!
      if (result.role !== 'tool' || !files.has(result.tool_call_id)) continue
      const bytes = Buffer.byteLength(result.content)
      remaining -= bytes
      if (remaining < 0) return
      if (bytes > 128 * 1024) continue
      const excerpt = sourceReference(result.content, names, span.foldedText)
      if (excerpt) return { id: result.tool_call_id, ...excerpt }
    }
  }
}
