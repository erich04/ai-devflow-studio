import { codingDigest } from '../coding-candidate-workspace'
import { textEdits } from './file-edits'
import type { CodingToolReceipt, NativeCodingSession } from '../native-coding-session'
import { row } from './public-checks'

type Objective = Pick<NativeCodingSession, 'objectiveVersion'>

// A completed call can still have been denied or skipped. All consumers of
// a file receipt must bind the objective, operation, path and result first.
function outcome(session: Objective, receipt: CodingToolReceipt, effect: 'read' | 'write') {
  if (
    receipt.objectiveVersion !== session.objectiveVersion ||
    receipt.status !== 'completed' ||
    receipt.effect !== effect ||
    receipt.error
  )
    return
  const result = row(receipt.result)
  if (result && !result.error && !result.denied && result.executed !== false) return result
}

export function textRead(session: Objective, receipt: CodingToolReceipt, path: string) {
  if (receipt.name !== 'read_file' && receipt.name !== 'read_ranges') return
  if (receipt.input.path !== path) return
  const result = outcome(session, receipt, 'read')
  if (!result || result.path !== path || result.binary) return
  const hash = result.hash
  if (typeof hash === 'string' && /^[0-9a-f]{64}$/u.test(hash)) return { result, hash }
}

export function observedSource(
  session: NativeCodingSession,
  path: string,
  hash: string,
  before = session.toolReceipts.length,
) {
  return session.toolReceipts.some((receipt, index) => {
    if (index >= before) return false
    const read = textRead(session, receipt, path)
    if (!read || read.hash !== hash) return false
    const observed = (value: unknown) => {
      const page = row(value)
      return (
        typeof page?.content === 'string' &&
        (page.content.length > 0 || (page.startLine === 1 && hash === codingDigest('')))
      )
    }
    const { result } = read
    return receipt.name === 'read_ranges'
      ? Array.isArray(result.ranges) && result.ranges.some(observed)
      : observed(result)
  })
}

export function textWrite(session: Objective, receipt: CodingToolReceipt, path: string) {
  if (textEdits.has(receipt.name) && receipt.input.path === path && receipt.input.encoding !== 'base64')
    return outcome(session, receipt, 'write')
}

// Previews can show placeholders. They never prove a complete source
// read or grant edit authority. Bind search hits to their individual paths.
function* preview(session: Objective, receipt: CodingToolReceipt, path: string): Generator<string> {
  if (receipt.name === 'search_text') {
    const result = outcome(session, receipt, 'read')
    if (!Array.isArray(result?.matches)) return
    for (const entry of result.matches) {
      const hit = row(entry)
      if (hit?.path !== path) continue
      if (typeof hit.text === 'string') yield hit.text
      if (Array.isArray(hit.context)) for (const piece of hit.context) if (typeof piece === 'string') yield piece
    }
    return
  }
  const read = textRead(session, receipt, path)
  if (!read) return
  const pages = receipt.name === 'read_ranges' ? read.result.ranges : [read.result]
  if (Array.isArray(pages))
    for (const page of pages) {
      const content = row(page)?.content
      if (typeof content === 'string') yield content
    }
}

type DiffPage = { offset: number; content: string }

// inspect_diff pages the redacted JSON by character, so a single marker
// can cross several reads. Join only contiguous pieces of the same diff.
export function* sourcePreviews(session: Objective & Pick<NativeCodingSession, 'toolReceipts'>, path: string) {
  const diffs = new Map<string, DiffPage[]>()
  for (const receipt of session.toolReceipts) {
    if (receipt.name !== 'inspect_diff') {
      yield* preview(session, receipt, path)
      continue
    }
    if (receipt.input.path !== path) continue
    const diff = outcome(session, receipt, 'read')
    const offset = receipt.input.offset ?? 0
    if (
      diff?.path !== path ||
      typeof diff.content !== 'string' ||
      typeof offset !== 'number' ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    )
      continue
    const key = JSON.stringify([diff.beforeHash, diff.afterHash])
    const parts = diffs.get(key) ?? []
    parts.push({ offset, content: diff.content })
    diffs.set(key, parts)
  }
  for (const parts of diffs.values()) {
    let joined = '',
      end = 0
    for (const { offset, content } of parts.sort((a, b) => a.offset - b.offset)) {
      if (offset > end) {
        if (joined) yield joined
        joined = ''
        end = offset
      }
      if (offset + content.length > end) {
        joined += content.slice(end - offset)
        end = offset + content.length
      }
    }
    if (joined) yield joined
  }
}
