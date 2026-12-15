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

export function textWrite(session: Objective, receipt: CodingToolReceipt, path: string) {
  if (textEdits.has(receipt.name) && receipt.input.path === path && receipt.input.encoding !== 'base64')
    return outcome(session, receipt, 'write')
}

// Previews can show placeholders. They never prove a complete source
// read or grant edit authority. Bind search hits to their individual paths.
export function* sourcePreviews(session: Objective, receipt: CodingToolReceipt, path: string): Generator<string> {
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
  if (receipt.name === 'inspect_diff' && receipt.input.path === path) {
    const diff = outcome(session, receipt, 'read')
    if (diff?.path === path && typeof diff.content === 'string') yield diff.content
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
