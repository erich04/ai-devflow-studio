import { codingDigest } from '../coding-candidate-workspace'
import type { NativeCodingSession } from '../native-coding-session'
import { row } from './public-checks'

type Scope = Pick<NativeCodingSession, 'id' | 'objectiveVersion'>

// An address in the session's read receipts. A reference never authorizes an
// edit or stands in for the full file digest at the workspace boundary.
export function editReference(scope: Scope, path: string, hash: string) {
  return (
    'r:' + codingDigest(JSON.stringify(['edit/v1', scope.id, scope.objectiveVersion, path, hash])).slice(0, 12)
  )
}

type ReadSession = Scope & Pick<NativeCodingSession, 'toolReceipts'>
function readDigest(
  session: ReadSession,
  read: ReadSession['toolReceipts'][number],
  path: string,
  expected: string,
) {
  if (
    read.objectiveVersion !== session.objectiveVersion ||
    read.status !== 'completed' ||
    read.effect !== 'read' ||
    read.error ||
    (read.name !== 'read_file' && read.name !== 'read_ranges') ||
    read.input.path !== path
  )
    return
  const result = row(read.result)
  if (
    !result ||
    result.editRef !== expected ||
    result.path !== path ||
    result.error ||
    result.denied ||
    result.binary ||
    result.executed === false ||
    typeof result.hash !== 'string' ||
    !/^[0-9a-f]{64}$/u.test(result.hash) ||
    editReference(session, path, result.hash) !== expected
  )
    return
  return result.hash
}

export function expectedFileDigest(session: ReadSession, tool: string, path: string, expected: string) {
  if (!/^(?:apply_patch|write_file)$/u.test(tool) || !/^r:[a-f0-9]{12}$/u.test(expected)) return expected
  const matches = new Set<string>()
  for (const read of session.toolReceipts) {
    const hash = readDigest(session, read, path, expected)
    if (hash) matches.add(hash)
  }
  // Unresolved and ambiguous references can never compare equal to a SHA-256
  // or to null. Never fall back to a prefix, the current file or creation.
  return matches.size === 1 ? [...matches][0]! : expected
}

// This is feedback for a *new* model turn, never an input substitution.
// Schema rejection has no filesystem observation, so a possible intervening
// edit invalidates the hint. A precondition failure can compare actual bytes.
export function retryEditReference(
  session: ReadSession,
  tool: string,
  input: unknown,
  currentHash?: string | null,
) {
  const path = row(input)?.path
  if (
    (tool !== 'apply_patch' && tool !== 'write_file') ||
    typeof path !== 'string' ||
    !path ||
    currentHash === null
  )
    return
  for (let i = session.toolReceipts.length - 1; i >= 0; i--) {
    const receipt = session.toolReceipts[i]!
    if (currentHash === undefined && receipt.effect !== 'read') return
    if (receipt.input.path !== path || !['read_file', 'read_ranges'].includes(receipt.name)) continue
    const ref = row(receipt.result)?.editRef
    if (typeof ref !== 'string' || !/^r:[a-f0-9]{12}$/u.test(ref)) return
    const observed = readDigest(session, receipt, path, ref)
    if (!observed || (currentHash !== undefined && observed !== currentHash)) return
    return expectedFileDigest(session, tool, path, ref) === observed ? ref : undefined
  }
}
