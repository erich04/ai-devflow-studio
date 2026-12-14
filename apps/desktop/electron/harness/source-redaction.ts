import {
  DEFAULT_TOOL_OFFLOAD_BYTES,
  redactSensitiveValue,
  redactSourceRead,
  type RecursiveRedactionResult,
} from '@ai-devflow/shared'
import { row } from './public-checks'

type Side = { hash: string; mode: number }
class PreparedPage {
  constructor(readonly result: RecursiveRedactionResult) {}
}

// A line or range can begin in the middle of a PEM block. Keep line numbers
// stable and avoid copying any of the block into search or read previews.
const marker = '[REDACTED:private_key]'
export function sourceLines(text: string) {
  const lines = text.split('\n')
  if (!text.includes('PRIVATE KEY-----')) return lines
  let secret = false
  for (const [i, line] of lines.entries()) {
    if (/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/u.test(line)) secret = true
    if (secret) lines[i] = marker
    if (/-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/u.test(line)) secret = false
  }
  return lines
}

export function sourceSearchPage() {
  const matches: Array<{ line: number; contextStart: number; text: string; context: string[] }> = []
  let redacted = false,
    truncated = false
  return {
    get size() {
      return matches.length
    },
    add(path: string, hash: string, lines: readonly string[], index: number, radius: number) {
      const start = Math.max(0, index - radius)
      const context = lines.slice(start, index + radius + 1)
      const cleaned = redactSourceRead({ path, hash, context })
      redacted ||= cleaned.redacted || context.includes(marker)
      const fields = row(cleaned.value)
      if (!fields || !Array.isArray(fields.context)) throw Error('Invalid search projection')
      const visible = fields.context.map((line: string) => line.slice(0, 500))
      truncated ||= context.some((s) => s.length > 500) || fields.context.some((s: string) => s.length > 500)
      matches.push({
        ...fields,
        line: index + 1,
        text: visible[index - start]!,
        contextStart: start + 1,
        context: visible,
      })
    },
    finish(metadata: Record<string, unknown> & { offset: number; totalMatches: number }) {
      const safe = redactSensitiveValue(metadata)
      // Prefer complete, addressable hits over slicing a JSON reply in the
      // offloader. Include the UTF-8 cost of the envelope and separators.
      const entries: typeof matches = []
      const header = {
        ...row(safe.value),
        matches: entries,
        returned: matches.length,
        displayedLinesTruncated: truncated,
        nextOffset: null as number | null,
      }
      let remaining = DEFAULT_TOOL_OFFLOAD_BYTES - Buffer.byteLength(JSON.stringify(header)) - 16
      for (const hit of matches) {
        let size = Buffer.byteLength(JSON.stringify(hit)) + 1
        if (size > remaining) {
          if (entries.length) break
          // Keep at least the hit, even for a large surrounding context.
          hit.context = [hit.text]
          hit.contextStart = hit.line
          header.displayedLinesTruncated = true
          size = Buffer.byteLength(JSON.stringify(hit)) + 1
        }
        entries.push(hit)
        remaining -= size
      }
      header.returned = entries.length
      const next = metadata.offset + entries.length
      if (next < metadata.totalMatches) header.nextOffset = next
      return new PreparedPage({ value: header, redacted: redacted || safe.redacted })
    },
  }
}

// Redact complete strings before JSON serialization and pagination. A path,
// credential or escape may straddle the requested page boundary.
export function sourceDiff(
  path: string,
  before: Side | undefined,
  after: Side | undefined,
  left: string,
  right: string,
  offset: number,
  limit: number,
) {
  const side = (entry: Side | undefined, content: string) => redactSourceRead({ path, hash: entry?.hash, content })
  const from = side(before, left),
    to = side(after, right)
  const content = JSON.stringify({
    before: row(from.value)?.content,
    after: row(to.value)?.content,
    beforeMode: before?.mode,
    afterMode: after?.mode,
  })
  return new PreparedPage({
    value: {
      path: row(from.value)?.path,
      beforeHash: before?.hash,
      afterHash: after?.hash,
      content: content.slice(offset, offset + limit),
      nextOffset: offset + limit < content.length ? offset + limit : null,
    },
    redacted: from.redacted || to.redacted,
  })
}

export function codingToolOutput() {
  // Bind the redaction policy to the exact host response, never to a field
  // supplied by a model, child, extension or arbitrary JSON value.
  const policy = new WeakMap<object, string | PreparedPage>()
  return {
    encode(name: string, result: unknown) {
      const prepared = result instanceof PreparedPage ? result : undefined
      const wire = Object.freeze({ data: JSON.stringify(prepared ? prepared.result.value : result) })
      policy.set(wire, prepared ?? name)
      return wire
    },
    redactResult(raw: unknown) {
      const entry = policy.get(raw as object)
      if (!entry) throw Error('Unrecognized coding tool result')
      if (entry instanceof PreparedPage) return { value: raw, redacted: entry.result.redacted }
      const redact = ['read_file', 'read_ranges', 'search_text'].includes(entry)
        ? redactSourceRead
        : redactSensitiveValue
      const result = redact(JSON.parse((raw as { data: string }).data))
      return {
        value: { data: JSON.stringify(result.value) },
        redacted:
          result.redacted || (redact === redactSourceRead && (raw as { data: string }).data.includes(marker)),
      }
    },
  }
}
