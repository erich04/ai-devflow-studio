import type { CodingRegressionProof } from '@ai-devflow/shared'
import { codingActiveMilliseconds } from '../coding-activity-clock'
import { codingManifestChanges, type CodingCandidateWorkspace } from '../coding-candidate-workspace'
import type { CodingCommandRunner } from '../coding-command-runner'
import type { LocalStore } from '../local-store'
import type { NativeCodingSession } from '../native-coding-session'
import { requireCodingPermission, CodingPermissionWait } from './permissions'
import { inspectProposal, ProposalRepair } from './proposal'
import { RegressionRejection } from './regression-comparison'
import { requireContributions } from './squad'
import { proveRegression } from './regression-proof'

type Host = {
  workspace: CodingCandidateWorkspace
  commands: CodingCommandRunner
  store: Pick<LocalStore, 'getNativeCodingSession' | 'saveNativeCodingSession'>
  authority: { expiresAt: string }
  assertAuthority(): Promise<void>
}

export type PreparedComparison = {
  targetDigest: string
  dependencyDigest: string
  proof: CodingRegressionProof
  current: () => Promise<void>
}

// Strict comparison is an explicitly authorized, durable test workflow. Keep
// its four per-command limits independent from the one-shot publication grant.
export async function prepareComparison(
  host: Host,
  session: NativeCodingSession,
  operationId: string,
  parent: AbortSignal,
  dependencyDigest: string,
  paths?: string[],
): Promise<PreparedComparison> {
  const { workspace, commands: runner } = host
  const binding = session.binding
  if (!binding?.verifyRegression || dependencyDigest !== binding.dependencyPlan?.digest)
    throw new ProposalRepair('regression_comparison: Preserve the original dependency inputs.')
  const remaining = Math.floor(
    Math.min(
      Date.parse(host.authority.expiresAt) - Date.now(),
      Date.parse(binding.authorizationExpiresAt ?? session.createdAt) - Date.now(),
      session.limits.maxActiveMilliseconds - codingActiveMilliseconds(session.activity),
    ),
  )
  if (!Number.isFinite(remaining) || remaining <= 0)
    throw new ProposalRepair('regression_comparison: Task time or authorization expired.')
  const signal = AbortSignal.any([parent, AbortSignal.timeout(Math.min(remaining, 2147483647))])
  const current = async () => {
    signal.throwIfAborted()
    await host.assertAuthority()
    const active = await host.store.getNativeCodingSession(session.id)
    if (
      !active ||
      active.status !== 'running' ||
      active.objectiveVersion !== session.objectiveVersion ||
      active.pendingInput.length ||
      !active.binding?.verifyRegression ||
      active.writerEpoch !== session.writerEpoch ||
      active.binding.testPlanDigest !== binding.testPlanDigest ||
      active.binding.dependencyPlan?.digest !== dependencyDigest ||
      active.children.some((c) => c.state === 'active') ||
      Date.parse(active.binding.authorizationExpiresAt ?? active.createdAt) <= Date.now() ||
      codingActiveMilliseconds(active.activity) >= active.limits.maxActiveMilliseconds
    )
      throw new ProposalRepair('regression_comparison: Task or authorization changed. Recheck before submitting.')
    signal.throwIfAborted()
  }
  try {
    await current()
    const target = await workspace.capture()
    const changes = codingManifestChanges(workspace.identity.base, target)
    await requireContributions(host.store, session, changes, target.digest, workspace)
    await inspectProposal(workspace, session, changes, target.digest, runner, signal, paths)
    const proof = await proveRegression({
      workspace,
      session,
      runner,
      signal,
      target,
      operationId,
      current,
      authorize: (value) =>
        requireCodingPermission(host.store, session.id, {
          id: operationId,
          kind: 'command',
          value,
          preapproved: true,
          details: '离线复现原始与候选版本的回归测试',
        }),
    })
    await current()
    return { targetDigest: target.digest, dependencyDigest, proof, current }
  } catch (error) {
    parent.throwIfAborted()
    if (error instanceof CodingPermissionWait || error instanceof ProposalRepair) throw error
    throw new ProposalRepair(
      'regression_comparison: ' +
        (error instanceof RegressionRejection
          ? error.message
          : 'Host could not confirm all four offline runs. Check the saved test runner, dependency inputs, command policy and isolated setup before retrying.'),
    )
  }
}

export async function verifiedComparison(
  comparison: PreparedComparison | undefined,
  targetDigest: string,
  dependencyDigest: string,
) {
  if (!comparison || comparison.targetDigest !== targetDigest || comparison.dependencyDigest !== dependencyDigest)
    throw new ProposalRepair(
      'regression_comparison: Candidate changed during comparison. Recheck the new revision.',
    )
  await comparison.current()
  return comparison.proof
}
