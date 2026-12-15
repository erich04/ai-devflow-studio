import type { NativeCodingSession } from '../native-coding-session'
import { expectedFileDigest } from './edit-reference'
import { applyExactPatch, CodingEditPreconditionError, type Patch } from './exact-patch'
import { textRead } from './file-receipt'
import { row } from './public-checks'

type Current = { hash: string; bytes: Buffer }
type Range = { startLine: number; limit: number }
type Session = Pick<NativeCodingSession, 'id' | 'objectiveVersion' | 'toolReceipts' | 'transcript'>

function visibleLines(session: Session, path: string, hash: string, { startLine, limit }: Range) {
  // A persisted read may have been masked or replaced by an offload pointer.
  // Require one actual tool message in this task containing every chosen line.
  const messages = new Map(
    session.transcript.flatMap((m) => (m.role === 'tool' ? [[m.tool_call_id, m.content] as const] : [])),
  )
  for (const receipt of session.toolReceipts) {
    const read = textRead(session, receipt, path)
    if (!read || read.hash !== hash) continue
    const wire = messages.get(receipt.id)
    if (!wire) continue
    let result
    try {
      result = row(JSON.parse(wire))
    } catch {
      continue
    }
    if (result?.path !== path || result.hash !== hash || result.editRef !== read.result.editRef) continue
    const ranges = receipt.name === 'read_ranges'
    const pages = ranges ? result.ranges : [result]
    const durable = ranges ? read.result.ranges : [read.result]
    if (!Array.isArray(pages) || !Array.isArray(durable)) continue
    for (const [i, page] of pages.entries()) {
      const data = row(page)
      const saved = row(durable[i])
      if (
        typeof data?.content !== 'string' ||
        typeof data.startLine !== 'number' ||
        !Number.isSafeInteger(data.startLine) ||
        data.startLine < 1 ||
        !saved ||
        data.content !== saved.content ||
        data.startLine !== saved.startLine
      )
        continue
      const first = startLine - data.startLine
      if (first < 0) continue
      const lines = data.content.split('\n').slice(first, first + limit)
      if (lines.length !== limit) continue
      const before = lines.join('\n')
      if (before.trim() && !before.includes('[REDACTED:')) return before
    }
  }
}

export function applyReadPatch(
  session: Session,
  path: string,
  current: Current,
  patch: Patch & { beforeRange?: Range },
) {
  const range = patch.beforeRange
  if (range === undefined) return applyExactPatch(current.bytes, patch)
  if (
    patch.before !== '' ||
    patch.additional !== undefined ||
    !Number.isSafeInteger(range.startLine) ||
    range.startLine < 1 ||
    !Number.isSafeInteger(range.limit) ||
    range.limit < 1 ||
    range.limit > 200
  )
    throw new CodingEditPreconditionError('range')
  let before = visibleLines(session, path, current.hash, range)
  if (!before) throw new CodingEditPreconditionError('range')
  // Verify line boundaries on the hash-checked bytes too. Keep the BOM and
  // final line ending outside the replacement. Uniqueness is still mandatory.
  const bytes = current.bytes
  let offset = bytes.subarray(0, 3).equals(Buffer.from('\uFEFF')) ? 3 : 0
  for (let line = 1; line < range.startLine; line++) {
    offset = bytes.indexOf(10, offset) + 1
    if (!offset) throw new CodingEditPreconditionError('range')
  }
  const raw = Buffer.from(before)
  const end = offset + raw.length
  if (!bytes.subarray(offset, end).equals(raw) || (end !== bytes.length && bytes[end] !== 10))
    throw new CodingEditPreconditionError('range')
  if (bytes[end] === 10 && before.endsWith('\r')) before = before.slice(0, -1)
  return applyExactPatch(bytes, { before, after: patch.after })
}

// A shrink alone cannot establish intent. Only intercept a small, verbatim
// replacement recently rejected as a patch on this very file and revision.
export function rejectedFragment(session: Session, path: string, current: Current, replacement: Buffer) {
  if (replacement.length * 2 >= current.bytes.length || replacement.length > 120000 || replacement.includes(0))
    return false
  const content = replacement.toString('utf8').trim()
  if (!content) return false
  for (const r of session.toolReceipts.slice(-16).reverse()) {
    if (
      r.objectiveVersion !== session.objectiveVersion ||
      r.name !== 'apply_patch' ||
      r.status !== 'completed' ||
      r.effect !== 'write' ||
      r.input.path !== path
    )
      continue
    const error = r.error || row(r.result)?.error
    const { expectedHash, before, after } = r.input
    if (
      typeof error !== 'string' ||
      !error.startsWith('Patch context ') ||
      typeof expectedHash !== 'string' ||
      typeof before !== 'string' ||
      Buffer.byteLength(before) * 2 >= current.bytes.length ||
      typeof after !== 'string' ||
      after.trim() !== content
    )
      continue
    if (expectedFileDigest(session, 'apply_patch', path, expectedHash) === current.hash) return true
  }
  return false
}

// A copied preview may originate from an older read, before an intervening
// rewrite. Count new occurrences only, so editing a fixture that already
// contains a literal placeholder or adding a new test remains possible.
export function copiedPlaceholder(session: Session, path: string, current: Current, replacement: Buffer) {
  if (!replacement.includes('[REDACTED:') || replacement.includes(0)) return false
  const markers = /\[REDACTED:[a-z0-9_]{1,80}\]/gu
  const delta = new Map<string, number>()
  for (const [s] of replacement.toString('utf8').matchAll(markers)) delta.set(s, (delta.get(s) ?? 0) + 1)
  if (!delta.size) return false
  for (const [s] of current.bytes.toString('utf8').matchAll(markers)) {
    if (delta.has(s)) delta.set(s, delta.get(s)! - 1)
  }
  if (![...delta.values()].some((count) => count > 0)) return false
  for (const receipt of session.toolReceipts) {
    const read = textRead(session, receipt, path)
    if (!read) continue
    const pages = receipt.name === 'read_ranges' ? read.result.ranges : [read.result]
    if (!Array.isArray(pages)) continue
    for (const page of pages) {
      const content = row(page)?.content
      if (typeof content !== 'string') continue
      for (const [s] of content.matchAll(markers)) {
        if ((delta.get(s) ?? 0) > 0) return true
      }
    }
  }
  return false
}
