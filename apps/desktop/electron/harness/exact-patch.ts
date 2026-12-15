import type { NativeToolJsonSchema } from '@ai-devflow/shared'
type Fragment = { before: string; after: string }
export type Patch = Fragment & {
  additional?: Fragment[]
  beforeRange?: { startLine: number; limit: number }
  diagnosticCount?: number
}
export function redactionMarkers(text: string) {
  return text.matchAll(/\[REDACTED:[a-z0-9_]{1,80}\]/giu)
}
const limit = 60_000
const maxAdditional = 7
const properties = {
  before: { type: 'string', maxLength: limit },
  after: { type: 'string', maxLength: limit },
} satisfies Record<string, NativeToolJsonSchema>
export const patchFields = {
  ...properties,
  diagnosticCount: { type: 'integer', minimum: 1, maximum: 8 },
  beforeRange: {
    type: 'object',
    properties: {
      startLine: { type: 'integer', minimum: 1, maximum: 10000000 },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
    },
    required: ['startLine', 'limit'],
    additionalProperties: false,
  },
  additional: {
    type: 'array',
    maxItems: maxAdditional,
    items: { type: 'object', properties, required: ['before', 'after'], additionalProperties: false },
  },
} satisfies Record<string, NativeToolJsonSchema>

// Only host-authored messages, hashes, confirmed read references and fragment indices may cross this boundary.
const reasons = {
  diagnostic:
    'requires the offered diagnosticCount, before and after on the same test and revision, without additional or beforeRange. Otherwise read the file and make a regular exact patch.',
  range:
    'requires a single visible, unmasked range from a read of this file and hash. Use read_ranges first. Set before="" and beforeRange={startLine,limit} for 1 to 200 lines. Omit additional.',
  fragment:
    'was rejected earlier and its replacement is only a fragment. Use apply_patch with before="" and beforeRange={startLine,limit} for explicitly read lines. Only use write_file with confirmWholeFile=true if you intend to discard the rest of this file.',
  retry_unavailable: 'has no matching rejected write. Read the file again and submit a fresh edit.',
  missing_context: 'was not found. Re-read the affected lines and use their exact text.',
  protected_context:
    'includes a redacted placeholder. Use a smaller visible fragment and preserve the protected text.',
  escaped_context: 'contains doubled backslashes. Match the decoded source, escaping only once for JSON.',
  ambiguous_context: 'matched more than once. Use a longer unique before fragment.',
  empty: 'requires a nonempty before fragment and an existing file.',
  overlap: 'must not overlap another edit in the same file.',
  size: 'exceeds the limit of 8 fragments or 60000 characters per side.',
}
type HashMismatch = {
  currentHash: string | null
  retryRef: string | undefined
  newPath?: boolean
  contentRef?: string | undefined
}

function retryAdvice(mismatch: HashMismatch) {
  if (mismatch.currentHash === null)
    return mismatch.newPath
      ? 'Check the path. If you intend to create a new file, call write_file with expectedHash="".'
      : 'Check the path and recent changes. The target does not exist.'
  if (mismatch.retryRef && /^p:[a-f0-9]{12}$/u.test(mismatch.retryRef))
    return `Retry this patch with expectedHash="${mismatch.retryRef}" from the confirmed write.`
  if (mismatch.retryRef && /^r:[a-f0-9]{12}$/u.test(mismatch.retryRef))
    return `Retry this edit with expectedHash="${mismatch.retryRef}" from the confirmed read.`
  return 'Read the file again. Set expectedHash to its current hash.'
}

function reuseAdvice(mismatch: HashMismatch) {
  const { retryRef, contentRef } = mismatch
  if (!retryRef || !/^r:[a-f0-9]{12}$/u.test(retryRef) || !contentRef || !/^w:[a-f0-9]{16}$/u.test(contentRef))
    return ''
  return ` If the rejected text was intentional, use retry_last_write with the same path and expectedHash="${retryRef}" to resubmit exactly that text. Include contentRef="${contentRef}".`
}

export class CodingEditPreconditionError extends Error {
  constructor(kind: HashMismatch | keyof typeof reasons, index?: number) {
    super(
      typeof kind === 'object'
        ? `File hash mismatch; current file hash is ${kind.currentHash ?? 'missing'}. No edit was applied. ` +
            retryAdvice(kind) +
            reuseAdvice(kind)
        : `Patch context ${reasons[kind]}${index === undefined ? '' : ' Fragment ' + (index + 1) + '.'} No edit was applied.`,
    )
  }
}

/** Match every fragment against the same hash-checked bytes. Never search a generated replacement. */
export function applyExactPatch(bytes: Buffer, patch: Patch) {
  if (patch.diagnosticCount !== undefined) throw new CodingEditPreconditionError('diagnostic')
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
        throw new CodingEditPreconditionError(kind, parts.length > 1 ? index : undefined)
      }
      if (!needle) reject('empty')
      if (!redactionMarkers(needle).next().done) reject('protected_context')
      const start = text.indexOf(needle)
      if (start < 0) {
        // Never retry with other bytes. These comparisons select a hint only.
        if (needle.includes('\\\\') && text.includes(needle.replaceAll('\\\\', '\\'))) reject('escaped_context')
        reject('missing_context')
      }
      if (text.indexOf(needle, start + 1) >= 0) reject('ambiguous_context')
      return { start, end: start + needle.length, content: lines(after), index }
    })
    .sort((a, b) => a.start - b.start)
  let output = '',
    offset = 0
  for (const e of edits) {
    if (e.start < offset) throw new CodingEditPreconditionError('overlap', e.index)
    output += text.slice(offset, e.start) + e.content
    offset = e.end
  }
  return output + text.slice(offset)
}
