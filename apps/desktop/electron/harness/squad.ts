import type { NativeCodingSession } from '../native-coding-session'
import type { CodingFileOperation } from '../coding-candidate-workspace'
import { ProposalRepair } from './proposal'
import { verifiedChildReport } from '../native-coding-delegation'
import { assignmentForChild } from './profiles'

type Store = { getNativeCodingSession(id: string): Promise<NativeCodingSession | undefined> }

// Check actual host-owned collection/merge records, never the lead's summary.
// A verifier must have inspected these exact bytes. Earlier investigation may
// precede edits but still belongs to the same objective.
export async function requireContributions(
  store: Store,
  root: NativeCodingSession,
  changes: CodingFileOperation[],
  target: string,
) {
  const selection = root.binding?.assignment
  if (!selection?.squad) return
  const pending = new Set(
    selection.squad.members.filter((member) => member.required).map((member) => member.profile.role),
  )
  for (const entry of root.children) {
    if (!pending.size) return
    if (entry.state !== 'included' || entry.stale || entry.reviewRevision) continue
    const session = await store.getNativeCodingSession(entry.sessionId)
    const relation = session?.parent
    const role = relation?.role
    if (
      !session ||
      !relation ||
      relation.codingRunId !== root.codingRunId ||
      relation.sessionId !== root.id ||
      relation.objectiveVersion !== root.objectiveVersion ||
      session.codingRunId !== entry.codingRunId ||
      !role ||
      role === 'reviewer' ||
      !pending.has(role)
    )
      continue
    const expected = assignmentForChild(selection, role, relation.paths)
    if (!expected || expected.digest !== session.binding?.assignment?.digest) continue
    if (relation.mode === 'read_only') {
      const report = verifiedChildReport(session)
      if (!report) continue
      if (role === 'verifier') {
        if (relation.baseDigest !== target) continue
        const affected = changes.filter((change) => change.after)
        if (
          affected.length &&
          !affected.some((change) =>
            report.sources.some((source) => source.path === change.path && source.hash === change.after?.hash),
          )
        )
          continue
      }
    } else {
      const revision = session.revisions.find((item) => item.id === entry.mergedChangeSetId)
      if (
        !revision?.operations.length ||
        !revision.operations.every((item) =>
          changes.some(
            (change) =>
              change.path === item.path &&
              change.after?.hash === item.after?.hash &&
              change.after?.mode === item.after?.mode,
          ),
        )
      )
        continue
    }
    pending.delete(role)
  }
  if (pending.size)
    throw new ProposalRepair(
      'Required squad contributions missing or stale: ' +
        [...pending].join(', ') +
        '. Collect or merge the current contributions. A verifier must read and cite a changed file from the final snapshot when available.',
    )
}
