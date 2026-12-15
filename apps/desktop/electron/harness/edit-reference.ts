import { codingDigest } from '../coding-candidate-workspace'
import type { CodingToolReceipt, NativeCodingSession } from '../native-coding-session'
import { row } from './public-checks'
import { textRead, textWrite } from './file-receipt'

type Scope = Pick<NativeCodingSession, 'id' | 'objectiveVersion'>

// An address in the session's read receipts. A reference never authorizes an
// edit or stands in for the full file digest at the workspace boundary.
export function editReference(scope: Scope, path: string, hash: string) {
  return (
    'r:' + codingDigest(JSON.stringify(['edit/v1', scope.id, scope.objectiveVersion, path, hash])).slice(0, 12)
  )
}

type EditSession = Scope & Pick<NativeCodingSession, 'toolReceipts'>
function readDigest(
  session: EditSession,
  read: EditSession['toolReceipts'][number],
  path: string,
  expected: string,
) {
  const observed = textRead(session, read, path)
  if (observed?.result.editRef === expected && editReference(session, path, observed.hash) === expected)
    return observed.hash
}

// A patch may build on bytes this task actually wrote. Keep the namespace
// separate from reads: a write receipt can never authorize a full rewrite.
export function patchReference(scope: Scope, path: string, hash: string) {
  return (
    'p:' + codingDigest(JSON.stringify(['patch/v1', scope.id, scope.objectiveVersion, path, hash])).slice(0, 12)
  )
}

function writtenPatch(session: EditSession, receipt: CodingToolReceipt, path: string) {
  const data = textWrite(session, receipt, path)
  const next = row(data?.nextPatch)
  if (
    !data ||
    !next ||
    !Array.isArray(data.changedPaths) ||
    data.changedPaths.length !== 1 ||
    data.changedPaths[0] !== path ||
    typeof next.hash !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(next.hash) ||
    next.expectedHash !== patchReference(session, path, next.hash)
  )
    return
  return { data, next, hash: next.hash }
}

export function visiblePatch(session: NativeCodingSession, receipt: CodingToolReceipt, path: string) {
  const patch = writtenPatch(session, receipt, path)
  if (!patch) return
  const { data, next } = patch
  // A durable receipt alone does not establish that the developer saw it.
  const message = session.transcript.find((m) => m.role === 'tool' && m.tool_call_id === receipt.id)
  if (message?.role !== 'tool') return
  try {
    const shown = row(JSON.parse(message.content))
    if (
      !shown ||
      shown.revision !== data.revision ||
      JSON.stringify(shown.nextPatch) !== JSON.stringify(next) ||
      JSON.stringify(shown.sourceDiagnostics) !== JSON.stringify(data.sourceDiagnostics) ||
      JSON.stringify(shown.typePreview) !== JSON.stringify(data.typePreview)
    )
      return
  } catch {
    return
  }
  return { data, next }
}

function writtenDigest(
  session: EditSession,
  write: EditSession['toolReceipts'][number],
  path: string,
  expected: string,
) {
  const patch = writtenPatch(session, write, path)
  if (patch?.next.expectedHash === expected) return patch.hash
}

export function expectedFileDigest(session: EditSession, tool: string, path: string, expected: string) {
  if (!/^[rp]:[a-f0-9]{12}$/u.test(expected)) return expected
  const written = expected.startsWith('p:')
  if (tool !== 'apply_patch' && !(tool === 'write_file' && !written)) return expected
  const resolve = written ? writtenDigest : readDigest
  const matches = new Set<string>()
  for (const receipt of session.toolReceipts) {
    const hash = resolve(session, receipt, path, expected)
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
  session: EditSession,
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
  if (tool === 'apply_patch' && currentHash) {
    const ref = patchReference(session, path, currentHash)
    if (expectedFileDigest(session, tool, path, ref) === currentHash) return ref
  }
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
