import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { acceptanceTraceFixture } from '@ai-devflow/shared/fixtures'
import { createWorkflowRuntime } from './workflow-runtime'
import { buildAgentReviewContext, createTestEvidenceArtifact, readTeamRepair, type AgentReviewResult, type DesktopPairingCredential } from '@ai-devflow/shared'
import { createLocalStore } from './local-store'
import { prepareRepairPlan } from './workflow-repair'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })
async function failed() {
  const root = await mkdtemp(path.join(tmpdir(), 'devflow-repair-'))
  roots.push(root)
  const dbPath = path.join(root, 'local.db')
  const store = await createLocalStore({ dbPath })
  const { run: initial, artifacts, evidence } = await acceptanceTraceFixture()
  initial.currentNodeId = evidence.nodeId
  initial.status = 'testing'
  for (const node of initial.nodes) {
    if (['clarify', 'design', 'build'].includes(node.stage)) node.status = 'success'
    if (node.id === evidence.nodeId) node.status = 'running'
  }
  await store.createWorkflow({ run: initial, artifacts, events: [] })
  evidence.status = 'failed'
  evidence.exitCode = 1
  evidence.stderr = 'SECRET STDOUT SHOULD STAY LOCAL'
  const artifact = createTestEvidenceArtifact(evidence)
  const result = await createWorkflowRuntime(store).execute({
    runId: initial.id, expectedRunUpdatedAt: initial.updatedAt, now: evidence.createdAt,
    command: { type: 'record_test_result', nodeId: evidence.nodeId, evidenceId: evidence.id, artifactId: artifact.id },
    candidates: { artifacts: [artifact], testEvidence: [evidence] },
  })
  if (!result.applied) throw Error(JSON.stringify(result.blockers))
  const run = result.run
  expect(run.status).toBe('failed')
  const target = { runId: run.id, nodeId: run.currentNodeId, version: run.version, evidenceId: evidence.id }
  const preview = await store.workflowRepair({ type: 'preview', target })
  if (preview.type !== 'preview') throw Error('Expected a repair plan')
  const confirm = { type: 'confirm', target, stamp: preview.stamp, selection: { reason: 'Bad color.', items: [0] } }
  return { dbPath, store, run, evidence, preview, confirm }
}

it('creates a single linked task from local evidence, persists it across restart and leaves the original task unchanged', async () => {
  const { store, dbPath, run, preview, confirm } = await failed()
  const before = await store.getRun(run.id)
  expect(preview.plan.route).toBe('local')
  expect(preview.plan.items[0]).toMatchObject({ label: 'AC-1', text: 'Return Green on desktop.' })
  expect(JSON.stringify(preview)).not.toContain('SECRET')
  const [first, second] = await Promise.all([store.workflowRepair(confirm), store.workflowRepair(confirm)])
  if (first.type !== 'created' || second.type !== 'created') throw Error('Expected a follow-up')
  expect(first.run.id).toBe(second.run.id)
  expect(first.run.request).toContain('Bad color.')
  expect(first.run.request).not.toContain('SECRET')
  expect(first.run.status).toBe('clarifying')
  expect(first.run.nodes.some(node => node.status === 'success')).toBe(false)
  expect(await store.listTestEvidence(first.run.id)).toHaveLength(0)
  expect(await store.listGitHubDeliveryIntents(first.run.id)).toHaveLength(0)
  expect(await store.getRun(run.id)).toEqual(before)
  store.close()
  const again = await createLocalStore({ dbPath })
  expect(await again.getRun(first.run.id)).toEqual(first.run)
  expect((await again.listRuns()).length).toBe(2)
  expect(await again.workflowRepair(confirm)).toMatchObject({ type: 'created', run: { id: first.run.id } })
  again.close()
})

it('refuses stale, extra and malformed inputs including a later test before confirmation', async () => {
  const { store, run, evidence, confirm } = await failed()
  for (const request of [
    { ...confirm, actorId: 'owner' }, { ...confirm, stamp: 'invalid' },
    { ...confirm, target: { ...confirm.target, version: 3 } },
    { ...confirm, target: { ...confirm.target, evidenceId: 'unrelated' } },
    { ...confirm, selection: { reason: 'Bad', items: [6] } },
    { ...confirm, selection: { reason: '/Users/example/private', items: [] } },
  ]) await expect(store.workflowRepair(request)).rejects.toThrow()
  await store.saveTestEvidence({ ...evidence, id: 'next', createdAt: '2026-11-11T11:11:11.111Z', status: 'passed', exitCode: 0 })
  await expect(store.workflowRepair(confirm)).rejects.toThrow()
  expect(await store.listRuns()).toHaveLength(1)
  expect((await store.getRun(run.id))?.status).toBe('failed')
  store.close()
})

it('makes a team handoff using current review gaps only, without copying raw reports or granting approvals', async () => {
  const { run, artifacts } = await acceptanceTraceFixture()
  const node = run.nodes.find(n => n.kind === 'acceptance')!
  run.status = 'paused_at_gate'
  run.currentNodeId = node.id
  node.status = 'running'
  const bundle = { id: 'acceptance-colors', kind: 'acceptance' as const, title: 'Color report', content: 'Color changed',
    summary: 'Color changed', runId: run.id, nodeId: node.id, updatedAt: run.updatedAt, redacted: true }
  artifacts.push(bundle)
  node.artifactIds = [bundle.id]
  const { manifest } = await buildAgentReviewContext({ run, node, artifacts,
    testEvidence: [], knowledgeDocuments: [], knowledgeChunks: [] })
  const review = {
    contextManifest: manifest,
    runId: run.id, projectId: run.projectId, nodeId: node.id, id: 'review', createdAt: '2026-11-11T11:11:11.111Z',
    missingEvidence: ['Add a new test', 'False positive', 'Explicitly excluded', '/Users/name/private'],
    feedback: [{ missingEvidenceIndex: 1, kind: 'false_positive' }],
    missingEvidenceDetails: [{ index: 2, requiresReview: false }],
    risks: ['Ordering is unspecified'],
  } as AgentReviewResult
  const pairing: DesktopPairingCredential = {
    tokenId: 'paired', projectId: 'team', organizationId: 'org', localProjectId: run.projectId,
    role: 'lead', userId: 'lead', authAccountId: 'a', createdAt: run.createdAt,
    projectMemberships: [{ projectId: 'team', userId: 'lead', role: 'lead' }],
  }
  const target = { runId: run.id, version: run.version, nodeId: node.id }
  const state = { run, artifacts, agentReviews: [review], testEvidence: [], githubDeliveryIntents: [], pairing, materialized: null }
  const draft = await prepareRepairPlan(target, state)
  expect(draft.plan.route).toBe('team')
  const { composeRepairRequest } = await import('@ai-devflow/shared')
  const brief = composeRepairRequest(draft.plan, { reason: 'Order differs.', items: draft.plan.items.map((_, i) => i) })
  expect(readTeamRepair(brief.text, 'team').request).toContain('Add a new test')
  expect(brief.request).toContain('Ordering is unspecified')
  expect(brief.text).not.toMatch(/False positive|Explicitly excluded|Users|private/)
  const { contextManifest: _oldManifest, ...legacy } = review
  for (const variant of [
    { ...state, agentReviews: [legacy] },
    { ...state, artifacts: artifacts.map(a => a.id === bundle.id ? { ...a, content: 'different' } : a) },
    { ...state, run: { ...run, request: 'different' } },
  ]) {
    const other = await prepareRepairPlan(target, variant)
    expect(other.plan.items.filter(item => item.type === 'issue')).toHaveLength(0)
    expect(other.stamp).not.toEqual(draft.stamp)
  }
  const changes = { ...state, agentReviews: [{ ...review, missingEvidence: ['Changed'] }] }
  expect((await prepareRepairPlan(target, changes)).stamp).not.toBe(draft.stamp)
  for (const bad of [
    { ...pairing, role: 'member' as const }, { ...pairing, expiresAt: '2020-01-01T00:00:00Z' },
    { ...pairing, localProjectId: 'wrong' }, { ...pairing, projectMemberships: [] },
  ]) await expect(prepareRepairPlan(target, { ...state, pairing: bad })).rejects.toThrow()
  await expect(prepareRepairPlan(target, { ...state, run: { ...run, status: 'completed' } })).rejects.toThrow()
})
