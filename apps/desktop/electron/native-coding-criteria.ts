import { resolveApprovedCriteria, resolveCodingApproval, type NativeCheckReceipt, type Artifact, type WorkflowRun } from '@ai-devflow/shared'
import { codingDigest } from './coding-candidate-workspace'
import { currentIndependentChecks, validateFrozenIndependentChecks } from './native-coding-independent-verification'
import { sourceUnits } from './native-coding-fixture-cases'
import type { CodingDeliveryEvidence } from './coding-evidence-v3'
import type { NativeCodingSession } from './native-coding-session'

export async function initialCodingCriteria(run: WorkflowRun, artifacts: readonly Artifact[]): Promise<NativeCodingSession['acceptance']> {
  const approval = await resolveCodingApproval(run, artifacts)
  if (!approval) return []
  return approval.items.map(({ text }, index) => ({
    id: 'criterion-' + codingDigest(approval.artifactId + ':' + index + ':' + text),
    objectiveVersion: 1, sourceRef: approval.artifactId + '@' + approval.revisionDigest, text,
    confirmation: 'approved_source', resolution: 'unresolved',
  }))
}

/** Link executed host checks by frozen criterion ID. Body text, output and
 * private labels stay inside the verifier. A human confirmation alone proves
 * nothing about execution. Fixed suites have no per-criterion assertion map. */
export async function independentReceipt(session: NativeCodingSession, evidence: CodingDeliveryEvidence): Promise<NativeCheckReceipt | undefined> {
  const binding = session.binding
  const result = evidence.result?.independentVerification
  if (!binding || binding.approvedVerification || !session.acceptance.length ||
      session.independentVerification?.humanInputs.length || result?.status !== 'passed' ||
      result.failedCriteria.length || result.invalidCriteria?.length ||
      evidence.result?.status !== 'passed' || evidence.result.exitCode !== 0 ||
      !['technical_completed', 'verified_no_change'].includes(evidence.status)) return
  const approval = await resolveApprovedCriteria(binding.context.run, binding.context.upstreamArtifacts)
  const plan = currentIndependentChecks(session)
  if (!approval || !plan || result.planDigest !== plan.digest || plan.baselineDigest !== binding.input?.digest ||
      plan.checks.length !== result.checkedCriteria.length || session.acceptance.length !== approval.items.length) return
  validateFrozenIndependentChecks(plan)
  const checked = new Set(result.checkedCriteria)
  if (!plan.checks.every(check => checked.has(check.criterionId))) return
  const sources = plan.coverage?.sources ?? plan.criteria
  const units = new Map((plan.coverage ? sourceUnits(sources) : []).map(unit => [unit.id, unit.criterionId]))
  const reference = approval.artifactId + '@' + approval.revisionDigest
  const criteria: NativeCheckReceipt['criteria'] = []
  for (const [index, item] of approval.items.entries()) {
    const row = session.acceptance[index]
    if (!row || row.sourceRef !== reference || row.text !== item.text || row.confirmation !== 'approved_source' ||
        row.resolution !== 'human_confirmed' || row.revisionDigest !== evidence.revisionDigest ||
        row.objectiveVersion !== session.objectiveVersion ||
        !sources.some(s => s.id === row.id && s.text === row.text && s.sourceRef === reference)) return
    const checks = plan.checks.flatMap((check, i) => {
      const owner = check.fixture ? units.get(check.fixture.units[0]!) : check.criterionId
      return owner === row.id ? [i + 1] : []
    })
    if (!checks.length) return
    const contextOnly = plan.coverage?.contextOnly.filter(note => units.get(note.unit) === row.id).length ?? 0
    criteria.push({ digest: item.digest, checks, contextOnly })
  }
  return { approvalId: approval.artifactId, approvalDigest: approval.revisionDigest, confirmedRevision: evidence.revisionDigest,
    planDigest: plan.digest, framework: plan.adapter?.kind ?? 'node', criteria }
}
