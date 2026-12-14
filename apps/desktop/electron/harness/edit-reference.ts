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

export function expectedFileDigest(
  session: Scope & Pick<NativeCodingSession, 'toolReceipts'>,
  tool: string,
  path: string,
  expected: string,
) {
  if (!/^(?:apply_patch|write_file)$/u.test(tool) || !/^r:[a-f0-9]{12}$/u.test(expected)) return expected
  const matches = new Set<string>()
  for (const read of session.toolReceipts) {
    if (
      read.objectiveVersion !== session.objectiveVersion ||
      read.status !== 'completed' ||
      read.effect !== 'read' ||
      read.error ||
      (read.name !== 'read_file' && read.name !== 'read_ranges') ||
      read.input.path !== path
    )
      continue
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
      continue
    matches.add(result.hash)
  }
  // Unresolved and ambiguous references can never compare equal to a SHA-256
  // or to null. Never fall back to a prefix, the current file or creation.
  return matches.size === 1 ? [...matches][0]! : expected
}
