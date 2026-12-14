import type { NativeToolJsonSchema } from '@ai-devflow/shared'
type Fragment = { before: string; after: string }
export type Patch = Fragment & { additional?: Fragment[] }
const limit = 60_000
const maxAdditional = 7
const properties = {
  before: { type: 'string', maxLength: limit },
  after: { type: 'string', maxLength: limit },
} satisfies Record<string, NativeToolJsonSchema>
export const patchFields = {
  ...properties,
  additional: {
    type: 'array',
    maxItems: maxAdditional,
    items: { type: 'object', properties, required: ['before', 'after'], additionalProperties: false },
  },
} satisfies Record<string, NativeToolJsonSchema>

// Only host-authored messages and a numeric fragment index can cross the safe error boundary.
const reasons = {
  missing_context: 'was not found. Re-read the affected lines and use their exact text.',
  ambiguous_context: 'matched more than once. Use a longer unique before fragment.',
  empty: 'requires a nonempty before fragment and an existing file.',
  overlap: 'must not overlap another edit in the same file.',
  size: 'exceeds the limit of 8 fragments or 60000 characters per side.',
}
export class CodingEditPreconditionError extends Error {
  constructor(kind: 'hash' | keyof typeof reasons, currentHash?: string | null, index?: number) {
    super(
      kind === 'hash'
        ? `File hash mismatch; current file hash is ${currentHash ?? 'missing'}. Re-read the file and use its complete hash, not the workspace revision. No edit was applied.`
        : `Patch context ${reasons[kind]}${index === undefined ? '' : ' Fragment ' + (index + 1) + '.'} No edit was applied.`,
    )
  }
}

/** Match every fragment against the same hash-checked bytes. Never search a generated replacement. */
export function applyExactPatch(bytes: Buffer, patch: Patch) {
  const parts = [patch, ...(patch.additional ?? [])]
  if (
    parts.length > maxAdditional + 1 ||
    (['before', 'after'] as const).some((key) => parts.reduce((size, p) => size + p[key].length, 0) > limit)
  )
    throw new CodingEditPreconditionError('size')
  // Keep the BOM and the file's line ending convention when reads or the model normalize CRLF.
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  const crlf = text.includes('\r\n') && !/(?<!\r)\n/u.test(text)
  const lines = (s: string) => (crlf ? s.replace(/\r?\n/gu, '\r\n') : s)
  const edits = parts
    .map(({ before, after }, index) => {
      const needle = lines(before)
      function reject(kind: keyof typeof reasons): never {
        throw new CodingEditPreconditionError(kind, undefined, parts.length > 1 ? index : undefined)
      }
      if (!needle) reject('empty')
      const start = text.indexOf(needle)
      if (start < 0) reject('missing_context')
      if (text.indexOf(needle, start + 1) >= 0) reject('ambiguous_context')
      return { start, end: start + needle.length, content: lines(after), index }
    })
    .sort((a, b) => a.start - b.start)
  let output = '',
    offset = 0
  for (const e of edits) {
    if (e.start < offset) throw new CodingEditPreconditionError('overlap', undefined, e.index)
    output += text.slice(offset, e.start) + e.content
    offset = e.end
  }
  return output + text.slice(offset)
}
