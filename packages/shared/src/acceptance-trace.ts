import type { AcceptanceReceipt } from './acceptance-cases'
import type { Artifact, CodingAgentRun, TestEvidence, WorkflowRun } from './domain'
import type { GitHubDeliveryIntent } from './github-delivery'
import { resolveDesignClarificationInput } from './design-input'
import { sha256Text } from './digest'

export type ApprovedCriteria = {
  runId: string
  projectId: string
  artifactId: string
  revision: number
  revisionDigest: string
  generatedAt: string
  nodeIds: string[]
  items: Array<{ id: string; text: string; digest: string }>
}

/** Structured coding inputs must resolve the same Gate as design. Legacy
 * workflows without a structured subject can still use their original brief. */
export async function resolveCodingApproval(run: WorkflowRun, artifacts: readonly Artifact[]): Promise<ApprovedCriteria | null> {
  if (!artifacts.some(a => a.runId === run.id && a.kind === 'clarification' && a.clarificationRevision)) return null
  const { artifact } = await resolveDesignClarificationInput(run, artifacts)
  const revision = artifact.clarificationRevision
  if (!revision || !revision.acceptanceCriteria.length) return null
  if (revision.acceptanceCriteria.length > 100 || !Number.isSafeInteger(revision.revision) ||
      revision.revision <= 0 || !Number.isFinite(Date.parse(revision.generatedAt)))
    throw new Error('Invalid or oversized approved acceptance scope. Verify the approved revision before coding.')
  const items = await Promise.all(revision.acceptanceCriteria.map(async (entry, index) => {
    const text = entry.trim()
    if (!text) throw new Error('Empty acceptance criterion')
    return { id: 'AC-' + (index + 1), text, digest: await sha256Text(text) }
  }))
  return {
    runId: run.id, projectId: run.projectId, artifactId: artifact.id, revision: revision.revision,
    revisionDigest: revision.revisionDigest, generatedAt: revision.generatedAt, items,
    nodeIds: run.nodes.filter(n => n.stage === 'test' || n.stage === 'build').map(n => n.id),
  }
}

/** Unverifiable legacy records remain available for manual review. */
export async function resolveApprovedCriteria(run: WorkflowRun, artifacts: readonly Artifact[]): Promise<ApprovedCriteria | null> {
  return resolveCodingApproval(run, artifacts).catch(() => null)
}

/** A precomputed approval can be passed to the synchronous bundle renderer.
 * Refuse to reuse it once the run, linked subject or ordered statements diverge. */
export function hasCurrentApproval(approval: ApprovedCriteria, run: WorkflowRun, artifacts: readonly Artifact[]) {
  if (approval.runId !== run.id || approval.projectId !== run.projectId) return false
  const gates = run.nodes.filter(n => n.stage === 'clarify' && n.kind === 'gate')
  const gate = gates[0]
  if (gates.length !== 1 || gate?.status !== 'success') return false
  const linked = artifacts.filter(a => a.runId === run.id && a.kind === 'clarification' && gate.artifactIds.includes(a.id))
  const revision = linked[0]?.clarificationRevision
  return linked.length === 1 && linked[0]?.id === approval.artifactId && revision?.status === 'approved' &&
    revision.revision === approval.revision && revision.revisionDigest === approval.revisionDigest &&
    revision.generatedAt === approval.generatedAt && revision.acceptanceCriteria.length === approval.items.length &&
    approval.items.every((item, index) => item.id === 'AC-' + (index + 1) && item.text === revision.acceptanceCriteria[index]?.trim())
}

type DeliveryRef = Pick<GitHubDeliveryIntent, 'runId' | 'localProjectId' | 'expectedCommitSha' | 'testEvidenceId' | 'status'> & {
  baseCommitSha?: string
  testEvidenceCreatedAt?: string
  completion?: { draft: boolean; pullRequestUrl: string }
}

export type AcceptanceBuild = Pick<CodingAgentRun, 'id' | 'runId' | 'nodeId' | 'projectId' | 'status' | 'startedAt' | 'testEvidenceId' | 'managedWorkspaceId'>
export function selectAcceptanceEvidence(run: WorkflowRun, tests: readonly TestEvidence[], delivery?: DeliveryRef, build?: AcceptanceBuild) {
  const owned = tests.filter(t => t.runId === run.id && t.projectId === run.projectId &&
    run.nodes.some(node => node.id === t.nodeId && (node.stage === 'test' || node.stage === 'build')))
  if (run.pullRequestUrl || delivery?.status === 'completed') {
    if (!run.pullRequestUrl || delivery?.status !== 'completed' || delivery.runId !== run.id ||
        delivery.localProjectId !== run.projectId || !delivery.completion?.draft ||
        delivery.completion.pullRequestUrl !== run.pullRequestUrl) return
    const exact = owned.filter(t => t.id === delivery.testEvidenceId)
    const test = exact[0]
    return exact.length === 1 && test?.status === 'passed' && test.exitCode === 0 &&
      typeof test.sourceCommitSha === 'string' && fullCommit.test(test.sourceCommitSha) &&
      (!test.execution?.acceptance || test.execution.acceptance.baseCommitSha === delivery.baseCommitSha) &&
      test.sourceCommitSha === delivery.expectedCommitSha && test.createdAt === delivery.testEvidenceCreatedAt ? test : undefined
  }
  // Select the attempt first. Never search backwards for a convenient pass.
  if (owned.some(t => !Number.isFinite(Date.parse(t.createdAt))) || new Set(owned.map(t => t.id)).size !== owned.length) return
  const [latest, second] = owned.filter(test => !test.reusedFrom && !test.sourceCommitSha)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
  if (!latest || (second && Date.parse(latest.createdAt) === Date.parse(second.createdAt))) return
  if (build && (build.runId !== run.id || build.projectId !== run.projectId ||
      !(Date.parse(build.startedAt) <= Date.parse(latest.createdAt)))) return
  if (latest.status === 'passed') {
    if (build && (build.status !== 'completed' || (build.managedWorkspaceId && latest.sourceTree?.workspaceId !== build.managedWorkspaceId))) return
    if (run.nodes.some(n => n.id === latest.nodeId && n.stage === 'build') &&
        (!build || build.nodeId !== latest.nodeId || build.testEvidenceId !== latest.id)) return
  }
  return latest
}

export type NativeCheckReceipt = {
  framework: 'node' | 'vitest'
  planDigest: string
  approvalId: string
  approvalDigest: string
  confirmedRevision: string
  criteria: Array<{ digest: string; checks: number[]; contextOnly: number }>
}

type Result = 'independent' | 'partial' | 'manual' | 'ambiguous' | 'baseline_mismatch' | 'incomplete' | 'failed' | 'passed'
export type CriterionTrace = ApprovedCriteria['items'][number] & {
  result: Result
  cases: AcceptanceReceipt['cases']
  independent?: Pick<NativeCheckReceipt, 'framework' | 'planDigest'> & { checks: number[]; contextOnly: number }
}

const fullCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
const sha256 = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)

function eligibleProof(evidence?: TestEvidence) {
  if (evidence?.execution?.mode !== 'container' || evidence.execution.network !== 'none') return
  const proof = evidence.execution.acceptance
  if (!proof || !Array.isArray(proof.criteria) || !proof.criteria.length || proof.criteria.length > 12 ||
      !Array.isArray(proof.cases) || !proof.cases.length || proof.cases.length > 24 ||
      !['passed', 'failed', 'baseline_mismatch', 'unavailable'].includes(proof.status) ||
      typeof proof.baseCommitSha !== 'string' || !fullCommit.test(proof.baseCommitSha) ||
      ![proof.planDigest, proof.baselineDigest, proof.candidateDigest, evidence.execution.snapshotDigest, evidence.execution.planDigest].every(sha256)) return
  const ids = new Set<string>()
  const cases = new Set<string>()
  for (const criterion of proof.criteria) {
    if (!criterion || typeof criterion.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,59}$/u.test(criterion.id) ||
        !sha256(criterion.digest) || ids.has(criterion.id)) return
    ids.add(criterion.id)
  }
  const byCriterion = new Map<string, number>()
  for (const item of proof.cases) {
    if (!item || !ids.has(item.criterionId)) return
    const index = (byCriterion.get(item.criterionId) ?? 0) + 1
    if (item.id !== item.criterionId + '.' + index || cases.has(item.id)) return
    byCriterion.set(item.criterionId, index)
    if (!['change', 'regression'].includes(item.kind) || !['matched', 'mismatch', 'not_run'].includes(item.baseline) ||
        !['passed', 'failed', 'not_run'].includes(item.candidate)) return
    cases.add(item.id)
  }
  if (!proof.cases.some(test => test.kind === 'change')) return
  if (ids.size !== byCriterion.size) return
  return proof
}

function eligibleNative(approval: ApprovedCriteria, evidence?: TestEvidence) {
  const verification = evidence?.codingVerification
  const receipt = verification?.independent
  if (!receipt || !verification || evidence?.status !== 'passed' || evidence.exitCode !== 0 || evidence.sourceCommitSha ||
      verification.schemaVersion !== 1 || verification.executionLocation !== 'private_verification' ||
      ![verification.revisionDigest, verification.productDigest, verification.environmentDigest, verification.testPlanDigest, receipt.planDigest].every(sha256) ||
      [verification.verificationBefore, verification.verificationAfter, verification.deliveryAfter].some(hash => hash !== verification.productDigest) ||
      receipt.confirmedRevision !== verification.revisionDigest ||
      receipt.approvalId !== approval.artifactId || receipt.approvalDigest !== approval.revisionDigest ||
      !['vitest', 'node'].includes(receipt.framework) || !Array.isArray(receipt.criteria) ||
      receipt.criteria.length !== approval.items.length) return
  const numbers = new Set<number>()
  for (const [index, row] of receipt.criteria.entries()) {
    if (!row || row.digest !== approval.items[index]?.digest || !Array.isArray(row.checks) || !row.checks.length ||
        row.checks.length > 100 || !Number.isInteger(row.contextOnly) || row.contextOnly < 0 || row.contextOnly > 250) return
    for (const n of row.checks) {
      if (!Number.isInteger(n) || n < 1 || n > 100 || numbers.has(n)) return
      numbers.add(n)
    }
  }
  return receipt
}

/** Historical case results only. The caller checks current tree or publication
 * applicability independently. These results never authorize or approve a Gate. */
export function traceAcceptance(approval: ApprovedCriteria, evidence?: TestEvidence): CriterionTrace[] {
  const owned = evidence && evidence.runId === approval.runId && evidence.projectId === approval.projectId &&
    approval.nodeIds.includes(evidence.nodeId) && Date.parse(evidence.createdAt) >= Date.parse(approval.generatedAt) ? evidence : undefined
  const proof = eligibleProof(owned)
  const native = !owned?.execution?.acceptance || proof?.status === 'passed' ? eligibleNative(approval, owned) : undefined
  return approval.items.map((item, index): CriterionTrace => {
    const matches = proof?.criteria?.filter(ref => ref.digest === item.digest)
    const check = native?.criteria[index]
    if (!matches?.length && !check) return { ...item, result: 'manual', cases: [] }
    if ((matches?.length ?? 0) > 1 || approval.items.some(other => other.id !== item.id && other.digest === item.digest))
      return { ...item, result: 'ambiguous', cases: [] }
    const link = native && check ? { independent: { framework: native.framework, planDigest: native.planDigest,
      checks: check.checks, contextOnly: check.contextOnly } } : {}
    if (!matches?.length || !proof) return { ...item, ...link, result: check?.contextOnly ? 'partial' : 'independent', cases: [] }
    const cases = proof.cases.filter(test => test.criterionId === matches[0]!.id)
    let result: Result = 'incomplete'
    if (proof.status === 'baseline_mismatch' || proof.cases.some(test => test.baseline === 'mismatch')) result = 'baseline_mismatch'
    else if (cases.some(test => test.candidate === 'failed')) result = 'failed'
    else if (cases.length && proof.status === 'passed' && proof.baselineDigest !== proof.candidateDigest &&
        evidence?.status === 'passed' && evidence.exitCode === 0 &&
        proof.cases.every(test => test.baseline === 'matched' && test.candidate === 'passed')) result = 'passed'
    return { ...item, ...link, result, cases }
  })
}
