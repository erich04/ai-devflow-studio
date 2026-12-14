import { textEdits } from './file-edits'
import type { CodingToolReceipt, NativeCodingSession } from '../native-coding-session'
import { row } from './public-checks'

type Objective = Pick<NativeCodingSession, 'objectiveVersion'>

// A completed call can still have been denied or skipped. All consumers of
// a file receipt must bind the objective, operation, path and result first.
function confirmed(session: Objective, receipt: CodingToolReceipt, path: string, effect: 'read' | 'write') {
  if (
    receipt.objectiveVersion !== session.objectiveVersion ||
    receipt.status !== 'completed' ||
    receipt.effect !== effect ||
    receipt.error ||
    receipt.input.path !== path
  )
    return
  const result = row(receipt.result)
  if (result && !result.error && !result.denied && result.executed !== false) return result
}

export function textRead(session: Objective, receipt: CodingToolReceipt, path: string) {
  if (receipt.name !== 'read_file' && receipt.name !== 'read_ranges') return
  const result = confirmed(session, receipt, path, 'read')
  if (!result || result.path !== path || result.binary) return
  const hash = result.hash
  if (typeof hash === 'string' && /^[0-9a-f]{64}$/u.test(hash)) return { result, hash }
}

export function textWrite(session: Objective, receipt: CodingToolReceipt, path: string) {
  if (textEdits.has(receipt.name) && receipt.input.encoding !== 'base64')
    return confirmed(session, receipt, path, 'write')
}
