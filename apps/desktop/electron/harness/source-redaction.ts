import { redactSensitiveValue, redactSourceRead, type RecursiveRedactionResult } from '@ai-devflow/shared'
import { row } from './public-checks'

type Side = { hash: string; mode: number }
class DiffPage {
  constructor(readonly result: RecursiveRedactionResult) {}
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
  return new DiffPage({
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
  const policy = new WeakMap<object, string | DiffPage>()
  return {
    encode(name: string, result: unknown) {
      const diff = result instanceof DiffPage ? result : undefined
      const wire = Object.freeze({ data: JSON.stringify(diff ? diff.result.value : result) })
      policy.set(wire, diff ?? name)
      return wire
    },
    redactResult(raw: unknown) {
      const entry = policy.get(raw as object)
      if (!entry) throw Error('Unrecognized coding tool result')
      if (entry instanceof DiffPage) return { value: raw, redacted: entry.result.redacted }
      const redact = ['read_file', 'read_ranges', 'search_text'].includes(entry)
        ? redactSourceRead
        : redactSensitiveValue
      const result = redact(JSON.parse((raw as { data: string }).data))
      return { value: { data: JSON.stringify(result.value) }, redacted: result.redacted }
    },
  }
}
