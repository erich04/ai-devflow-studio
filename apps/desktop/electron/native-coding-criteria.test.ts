// @vitest-environment node
import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import {
  createAcceptanceEvidenceBundleArtifact, createRemoteTestEvidenceSummary, createWorkflowRunFromRequest,
  resolveApprovedCriteria, traceAcceptance,
} from '@ai-devflow/shared'
import { codingDigest } from './coding-candidate-workspace'
import { independentReceipt, initialCodingCriteria } from './native-coding-criteria'
import { fixtureCodingApproval } from './native-coding-criteria.fixture'
import { codingHarnessFixture, codingToolReply } from './native-coding-test-fixture'

it('ignores unrelated approvals and stops before coding on a mutated Gate subject', async () => {
  const workflow = createWorkflowRunFromRequest({ runId: 'colors', title: 'Colors', request: 'Only desktop', projectId: 'desktop',
    creatorId: 'user', branchName: 'test', now: new Date().toISOString() })
  const artifacts = await fixtureCodingApproval(workflow, ['Green'])
  const other = structuredClone(artifacts.at(-1)!)
  other.id = 'earlier'
  other.clarificationRevision!.acceptanceCriteria = ['Not the current request']
  artifacts.unshift(other)
  const criteria = await initialCodingCriteria(workflow.run, artifacts)
  expect(criteria.map(row => row.text)).toEqual(['Green'])
  expect(criteria[0]!.sourceRef).toBe('operator-criteria@' + artifacts.at(-1)!.clarificationRevision!.revisionDigest)
  artifacts.at(-1)!.clarificationRevision!.acceptanceCriteria = ['Changed']
  await expect(initialCodingCriteria(workflow.run, artifacts)).rejects.toThrow()
})

it('links only actual V3 host checks and confirmed criteria to the delivered revision without recording private code', async () => {
  const original = 'export const value = 1\n'
  const content = 'export const value = 2\n'
  const criteria = ['Export the new value 2.', 'Keep a numeric value.']
  let turn = 0
  const fixture = await codingHarnessFixture(async () => ++turn === 1
    ? codingToolReply('write', 'write_file', { path: 'answer.mjs', content, expectedHash: codingDigest(original) })
    : codingToolReply('submit', 'propose_changeset', { summary: 'Update export' }),
  undefined, {}, async request => {
    const { source } = JSON.parse(request.messages[0]!.content!)
    expect(source.criteria.map((row: { text: string }) => row.text)).toEqual(criteria)
    return codingToolReply('draft', 'submit_independent_checks', { checks: [
      { criterionId: source.criteria[1].id, body: "const {value} = await import('./answer.mjs'); check(typeof value === 'number');" },
      { criterionId: source.criteria[0].id, body: "const {value} = await import('./answer.mjs'); check(value === 2);" },
    ] })
  }, { criteria, baselineFiles: { 'answer.mjs': original }, omitSampleSource: true })
  try {
    const { run, upstreamArtifacts } = fixture.context
    const approval = (await resolveApprovedCriteria(run, upstreamArtifacts))!
    await fixture.authorize()
    await fixture.executor.settled('coding')
    const view = (await fixture.get()).snapshot
    expect(view.status, JSON.stringify(view.pauseReason)).toBe('review')
    expect(view.acceptance?.map(row => row.text)).toEqual(criteria)
    const result = await fixture.executor.harness!.command({ protocolVersion: 2, type: 'approve', codingRunId: 'coding', commandId: 'approve',
      expectedVersion: view.version, objectiveVersion: view.objectiveVersion, revisionDigest: view.revision!.digest,
      confirmedCriteria: view.acceptance!.map(row => row.id) }, async () => {})
    expect(result.snapshot.status, JSON.stringify(result.snapshot.evidence)).toBe('completed')
    const evidence = result.completion!.testEvidence!
    const receipt = evidence.codingVerification!.independent
    expect(receipt).toMatchObject({ framework: 'node', approvalDigest: approval.revisionDigest,
      approvalId: approval.artifactId, confirmedRevision: view.revision!.digest,
      criteria: [{ digest: approval.items[0]!.digest, checks:[2] }, { digest: approval.items[1]!.digest, checks:[1] }] })
    const remote = createRemoteTestEvidenceSummary(evidence)
    expect(remote).not.toHaveProperty('codingVerification')
    expect(JSON.stringify(remote)).not.toContain(receipt!.planDigest)
    const archive = createAcceptanceEvidenceBundleArtifact({
      run, artifacts: upstreamArtifacts, approvedCriteria: approval, latestBuild: { ...result.codingRun, status: 'completed',
        managedWorkspaceId: fixture.context.workspace.id, testEvidenceId: evidence.id }, codingDiffs: [], testEvidence: [evidence], now: evidence.createdAt,
    })
    expect(archive.content).toContain('AC-1 · independent · V3 node checks 2 passed')
    expect(archive.content).not.toMatch(/answer\.mjs|Export the new|value ===|numeric|import\(/)
    expect(JSON.stringify(receipt)).not.toMatch(/answer\.mjs|Export the new|value ===|numeric|import\(/)
    const results = () => traceAcceptance(approval, evidence).map(row => row.result)
    expect(results()).toEqual(['independent', 'independent'])
    expect(traceAcceptance({ ...approval, revisionDigest: 'f'.repeat(64) }, evidence).map(row => row.result)).toEqual(['manual', 'manual'])
    const stored = (await fixture.store.getNativeCodingSession('native-coding'))!
    const delivery = stored.deliveryEvidence.at(-1)!
    expect(await independentReceipt(stored, delivery)).toEqual(receipt)
    const partial = structuredClone(delivery)
    partial.result!.independentVerification!.checkedCriteria.pop()
    expect(await independentReceipt(stored, partial)).toBeUndefined()
    stored.acceptance[0]!.resolution = 'unresolved'
    expect(await independentReceipt(stored, delivery)).toBeUndefined()
    receipt!.criteria[0]!.checks = [1]
    expect(results()).toEqual(['manual', 'manual'])
    receipt!.criteria[0]!.checks = [2]
    evidence.codingVerification!.deliveryAfter = '0'.repeat(64)
    expect(results()).toEqual(['manual', 'manual'])
  } finally {
    await fixture.executor.shutdown()
    fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 30000)
