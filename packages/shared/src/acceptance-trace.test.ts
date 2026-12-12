import { expect, it } from 'vitest'
import { acceptanceTraceFixture } from './acceptance-trace.fixture'
import { resolveCodingApproval, resolveApprovedCriteria, traceAcceptance, selectAcceptanceEvidence } from './acceptance-trace'
import { createAcceptanceEvidenceBundleArtifact } from './workflow'

it('matches unique trimmed text from the approved Gate and includes every associated example regardless of numbering', async () => {
  const { run, artifacts, approval, evidence } = await acceptanceTraceFixture()
  const draft = structuredClone(approval)
  draft.id = 'later'
  draft.clarificationRevision!.status = 'draft'
  draft.clarificationRevision!.acceptanceCriteria = ['Ignore this draft']
  const criteria = await resolveApprovedCriteria(run, [...artifacts, draft])
  expect(criteria?.revision).toBe(2)
  const rows = traceAcceptance(criteria!, evidence)
  expect(rows.map(r => [r.id, r.result, r.cases.map(test => test.id)])).toEqual([
    ['AC-1','passed',['AC-2.1']], ['AC-2','passed',['web.1','web.2']], ['AC-3','manual',[]],
  ])
  approval.clarificationRevision!.acceptanceCriteria[1] = 'Changed after approval'
  expect(await resolveApprovedCriteria(run, artifacts)).toBeNull()
})

it('never infers coverage from the ordinal, success of another test, a different run, or an older receipt', async () => {
  const { run, artifacts, evidence } = await acceptanceTraceFixture(['Incorrect', 'Different'])
  const criteria = await resolveApprovedCriteria(run, artifacts)
  const results = () => traceAcceptance(criteria!, evidence).map(row => row.result)
  expect(results()).toEqual(['manual','manual'])
  const current = await acceptanceTraceFixture()
  const expected = (await resolveApprovedCriteria(current.run, current.artifacts))!
  for (const source of [{ ...evidence, projectId: 'other' }, { ...evidence, runId: 'other' },
    { ...evidence, nodeId: 'other' }, { ...evidence, createdAt: '2025-01-01T00:00:00Z' }]) {
    expect(traceAcceptance(expected, source).every(item => item.result === 'manual')).toBe(true)
  }
  delete evidence.execution!.acceptance!.criteria
  expect(traceAcceptance(expected, evidence).every(item => item.result === 'manual')).toBe(true)
})

it('reports ambiguity and never calls a failed or interrupted check a pass', async () => {
  const { run, artifacts, evidence } = await acceptanceTraceFixture(['Return Green on desktop.', 'Return Green on desktop. ', 'Keep the Web default.'])
  const criteria = await resolveApprovedCriteria(run, artifacts)
  const proof = evidence.execution!.acceptance!
  const results = () => traceAcceptance(criteria!, evidence).map(row => row.result)
  expect(results()).toEqual(['ambiguous','ambiguous','passed'])
  proof.cases[2]!.candidate = 'failed'
  proof.status = 'failed'
  evidence.status = 'failed'
  evidence.exitCode = 1
  expect(results()[2]).toBe('failed')
  proof.status = 'unavailable'
  proof.cases[2]!.candidate = 'not_run'
  expect(results()[2]).toBe('incomplete')
  proof.status = 'baseline_mismatch'
  proof.cases[0]!.baseline = 'mismatch'
  expect(results()[2]).toBe('baseline_mismatch')
  proof.criteria!.push({ id: 'other', digest: proof.criteria![1]!.digest })
  proof.cases.push({ ...proof.cases[2]!, id: 'other.1', criterionId: 'other' })
  expect(results()[2]).toBe('ambiguous')
})

it('uses the latest attempt without cherry-picking a pass, or only the exact test of a published delivery', async () => {
  const { run, evidence } = await acceptanceTraceFixture()
  const newer = { ...evidence, id:'retry', status:'failed' as const, exitCode:1, createdAt:'2026-11-11T01:00:00Z' }
  const tests = [newer, evidence, { ...newer, id:'other', projectId:'outside' }]
  evidence.sourceCommitSha = '1'.repeat(40)
  expect(selectAcceptanceEvidence(run, [evidence])).toBeUndefined()
  expect(selectAcceptanceEvidence(run, tests)?.id).toBe('retry')
  run.pullRequestUrl = 'https://example.invalid/pull/123'
  expect(selectAcceptanceEvidence(run, tests)).toBeUndefined()
  const delivery = { status:'completed' as const, runId:run.id, localProjectId:run.projectId, expectedCommitSha:evidence.sourceCommitSha!,
    testEvidenceId:evidence.id, testEvidenceCreatedAt:evidence.createdAt, baseCommitSha:evidence.execution!.acceptance!.baseCommitSha,
    completion:{ draft:true as const, pullRequestUrl:run.pullRequestUrl } }
  expect(selectAcceptanceEvidence(run, tests, delivery)).toBe(evidence)
  expect(selectAcceptanceEvidence(run, tests, { ...delivery, baseCommitSha:'3'.repeat(40) })).toBeUndefined()
  expect(selectAcceptanceEvidence(run, tests, { ...delivery, testEvidenceCreatedAt:newer.createdAt })).toBeUndefined()
  expect(selectAcceptanceEvidence(run, tests, { ...delivery, expectedCommitSha:'3'.repeat(40) })).toBeUndefined()
  expect(selectAcceptanceEvidence(run, tests, { ...delivery, testEvidenceId:'retry' })).toBeUndefined()
})

it('includes historical links with no private requirements or unreviewed example payloads in the bundle', async () => {
  const { run, artifacts, evidence } = await acceptanceTraceFixture()
  const approvedCriteria = await resolveApprovedCriteria(run, artifacts)
  const bundle = createAcceptanceEvidenceBundleArtifact({ run, artifacts, codingDiffs: [], testEvidence: [evidence],
    approvedCriteria:approvedCriteria!, now:evidence.createdAt })
  expect(bundle.content).toContain('AC-1')
  expect(bundle.content).toContain('AC-2.1')
  expect(bundle.content).toContain('web.2')
  expect(bundle.content).toContain('AC-3')
  expect(bundle.content).toContain('evidence-colors')
  expect(bundle.content).not.toMatch(/Check legibility|Keep the Web default|Return Green/)
})

it('declines malformed hashes, unsupported case outcomes and receipts without a real change', async () => {
  const { run, artifacts, evidence } = await acceptanceTraceFixture()
  const approval = (await resolveApprovedCriteria(run, artifacts))!
  const proof = evidence.execution!.acceptance!
  const results = () => traceAcceptance(approval, evidence).map(row => row.result)
  for (const key of ['baselineDigest','candidateDigest','planDigest','baseCommitSha'] as const) {
    const saved = proof[key]
    proof[key] = 'truncated'
    expect(results().every(result => result === 'manual')).toBe(true)
    proof[key] = saved
  }
  proof.cases[0]!.kind = 'regression'
  expect(results()[0]).toBe('manual')
  proof.cases[0]!.kind = 'change'
  Object.assign(proof.cases[0]!, { candidate: 'unrecognized' })
  expect(results()[0]).toBe('manual')
})

it('invalidates a loaded link on revision changes or when the gate is reopened', async () => {
  const { run, artifacts, approval, evidence } = await acceptanceTraceFixture()
  const approvedCriteria = (await resolveApprovedCriteria(run, artifacts))!
  const create = () => createAcceptanceEvidenceBundleArtifact({ run, artifacts, codingDiffs: [], testEvidence: [evidence],
    approvedCriteria, now: evidence.createdAt })
  const gate = run.nodes.find(node => node.kind === 'gate' && node.stage === 'clarify')!
  gate.status = 'running'
  expect(create().content).not.toContain('AC-2.1')
  gate.status = 'success'
  approval.clarificationRevision!.acceptanceCriteria.reverse()
  expect(create().content).not.toContain('AC-2.1')
})

it('counts only actual attempts and rejects a superseded Build workspace even when its tree remains intact', async () => {
  const { run, evidence } = await acceptanceTraceFixture()
  const build = { ...evidence, nodeId: run.nodes.find(n => n.stage === 'build')!.id,
    sourceTree: { digest: '2'.repeat(64), workspaceId: 'work' } }
  delete build.sourceCommitSha
  const latest = { id: 'coding', runId: run.id, projectId: run.projectId, status: 'completed' as const,
    startedAt: run.createdAt, nodeId: build.nodeId, managedWorkspaceId: 'work', testEvidenceId: build.id }
  const tests = [build, { ...build, id: 'confirmation', createdAt: '2026-11-10T10:30:00.000Z',
    reusedFrom: { evidenceId: build.id, codingRunId: latest.id, verifiedAt: '2026-11-10T10:30:00.000Z' } }]
  expect(selectAcceptanceEvidence(run, tests, undefined, latest)).toBe(build)
  expect(selectAcceptanceEvidence(run, tests)).toBeUndefined()
  expect(selectAcceptanceEvidence(run, tests, undefined, { ...latest, testEvidenceId: 'new' })).toBeUndefined()
  expect(selectAcceptanceEvidence(run, tests, undefined, { ...latest, managedWorkspaceId: 'new' })).toBeUndefined()
  expect(selectAcceptanceEvidence(run, tests, undefined, { ...latest, status:'failed' })).toBeUndefined()
  expect(selectAcceptanceEvidence(run, [{ ...build, nodeId:evidence.nodeId }], undefined,
    { ...latest, startedAt: '2026-11-10T11:00:00.000Z' })).toBeUndefined()
})

it('limits coding authority to the approved Gate, including when old structured revisions still say approved', async () => {
  const { run, artifacts, approval } = await acceptanceTraceFixture()
  const old = structuredClone(approval)
  old.id = 'earlier'
  old.clarificationRevision!.acceptanceCriteria = ['Older, unrelated criterion']
  const selected = await resolveCodingApproval(run, [old, ...artifacts])
  expect(selected?.items.map(item => item.text)).toEqual(approval.clarificationRevision!.acceptanceCriteria)
  expect(await resolveCodingApproval(run, [])).toBeNull()
  await expect(resolveCodingApproval(run, [approval])).rejects.toThrow()
  approval.clarificationRevision!.acceptanceCriteria[1] = 'Changed after review'
  await expect(resolveCodingApproval(run, artifacts)).rejects.toThrow()
  approval.clarificationRevision!.status = 'draft'
  await expect(resolveCodingApproval(run, artifacts)).rejects.toThrow()
})
