import type { CodingAgentRun, WorkflowRun, VerifiedRepair } from '@ai-devflow/shared'
import { verifyCodingChangeSetDigest } from './coding-change-set'
import { isCodingTestInput } from './coding-test-inputs'
import type { LocalStore } from './local-store'

/** Reconstruct links from durable host receipts, including runs predating
 * this feature. Never pair by timestamps, text similarity or the last pass. */
export async function verifiedRepairHistory(
  store: Pick<
    LocalStore,
    'listCodingAgentEvents' | 'listCodingPermissionRequests' | 'listCodingPermissionDecisions' | 'listCodingChangeSets'
  >,
  run: WorkflowRun,
  builds: CodingAgentRun[],
) {
  const proofs: VerifiedRepair[] = []
  for (const build of builds) {
    if (
      build.runId !== run.id ||
      build.projectId !== run.projectId ||
      build.engine !== 'native' ||
      build.status !== 'completed' ||
      !build.changeSetId ||
      !build.testEvidenceId ||
      !build.managedWorkspaceId
    )
      continue
    const sets = await store.listCodingChangeSets(build.id)
    const relevant = sets.filter(
      (row) =>
        row.codingRunId === build.id && row.workspaceId === build.managedWorkspaceId && row.projectId === run.projectId,
    )
    const repair = relevant.find((row) => row.id === build.changeSetId && row.phase === 'repair')
    if (!repair) continue
    const [events, requests, decisions] = await Promise.all([
      store.listCodingAgentEvents(build.id),
      store.listCodingPermissionRequests(build.id),
      store.listCodingPermissionDecisions(build.id),
    ])
    const scope = (row: { runId: string; nodeId: string; codingRunId: string }) =>
      row.runId === run.id && row.nodeId === build.nodeId && row.codingRunId === build.id
    // The runtime also publishes a completion event for the same pass.
    // Only the executor's digest-bound events describe an exact Change Set.
    const tests = events.filter(
      (row) =>
        scope(row) &&
        row.kind === 'test' &&
        row.redacted &&
        typeof row.metadata?.changeSetId === 'string' &&
        typeof row.metadata.changeSetDigest === 'string',
    )
    const [failed, passed] = tests.sort((a, b) => a.sequence - b.sequence)
    if (
      !failed ||
      !passed ||
      tests.length !== 2 ||
      failed.sequence >= passed.sequence ||
      !['failed', 'timed_out'].includes(String(failed.metadata?.status)) ||
      typeof failed.metadata?.evidenceId !== 'string' ||
      passed.metadata?.status !== 'passed' ||
      passed.metadata.evidenceId !== build.testEvidenceId ||
      passed.metadata.changeSetId !== repair.id ||
      passed.metadata.changeSetDigest !== repair.changeSetDigest
    )
      continue
    const initial = relevant.find(
      (row) =>
        row.id === failed.metadata?.changeSetId &&
        row.phase === 'initial' &&
        row.changeSetDigest === failed.metadata?.changeSetDigest,
    )
    if (!initial) continue
    try {
      verifyCodingChangeSetDigest(initial)
      verifyCodingChangeSetDigest(repair)
    } catch {
      continue
    }
    function approved(id: string, digest: string) {
      const grants = requests.filter(
        (row) =>
          scope(row) &&
          row.origin === 'coding_executor' &&
          row.status === 'approved' &&
          row.changeSetId === id &&
          row.changeSetDigest === digest,
      )
      if (grants.length !== 1) return
      const receipt = decisions.filter((d) => d.codingRunId === build.id && d.requestId === grants[0]!.id)
      if (receipt.length === 1 && receipt[0]?.decision === 'approved' && !receipt[0].supersededBy) return receipt[0]
    }
    const approval = approved(repair.id, repair.changeSetDigest)
    if (!approval || !approved(initial.id, initial.changeSetDigest)) continue
    const permission = events.filter(
      (row) =>
        scope(row) &&
        row.kind === 'permission' &&
        row.sequence > failed.sequence &&
        row.sequence < passed.sequence &&
        row.metadata?.requestId === approval.requestId &&
        row.metadata.changeSetId === repair.id &&
        row.metadata.changeSetDigest === repair.changeSetDigest,
    )
    if (permission.length !== 1) continue
    const paths = repair.changes.map((c) => c.path)
    proofs.push({
      runId: run.id,
      projectId: run.projectId,
      nodeId: build.nodeId,
      codingRunId: build.id,
      failedId: failed.metadata.evidenceId,
      rerunId: build.testEvidenceId,
      changeSetId: repair.id,
      digest: repair.changeSetDigest,
      decisionId: approval.id,
      paths,
      changedTestInputs: paths.some(isCodingTestInput),
    })
  }
  return proofs
}
