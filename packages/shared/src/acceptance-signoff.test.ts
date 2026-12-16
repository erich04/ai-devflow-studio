import { expect, it } from 'vitest'
import { buildAgentReviewContext, createFakeAgentProvider, runKnowledgeReviewAgent } from './agent-review'
import { acceptanceTraceFixture } from './acceptance-trace.fixture'
import { acceptanceSignoff, matchesAcceptanceSignoff } from './acceptance-signoff'
import type { Artifact } from './domain'

async function example() {
  const { run, artifacts, evidence } = await acceptanceTraceFixture()
  run.status = 'paused_at_gate'
  const node = run.nodes.find(n => n.kind === 'acceptance')!
  run.currentNodeId = node.id
  node.status = 'running'
  const bundle: Artifact = {
    id: 'packet', runId: run.id, nodeId: node.id, kind: 'acceptance', title: 'Acceptance',
    summary: 'Ready', content: 'Desktop and Web results', updatedAt: run.updatedAt, redacted: true,
  }
  node.artifactIds = [bundle.id]
  artifacts.push(bundle)
  const context = await buildAgentReviewContext({ run, node, artifacts, testEvidence: [evidence],
    knowledgeDocuments: [], knowledgeChunks: [] })
  const { review } = await runKnowledgeReviewAgent({
    request: { id: 'signoff', runId: run.id, nodeId: node.id, projectId: run.projectId,
      requestedBy: run.creatorId, runtime: 'electron' },
    context, provider: createFakeAgentProvider(), now: () => '2026-11-10T09:36:00.000Z',
  })
  return { run, node, artifacts, bundle, reviews: [review], actorId: run.creatorId }
}

it('binds the exact approval target to the actor, run, bundle, AI conclusion and review feedback', async () => {
  const input = await example()
  const { run, reviews: [review] } = input
  const first = await acceptanceSignoff(input)
  expect(first?.identity).toMatchObject({ runVersion: run.version, reviewId: review!.id, artifactId: 'packet' })
  expect(matchesAcceptanceSignoff(first!.identity, undefined)).toBe(false)
  expect(matchesAcceptanceSignoff(first!.identity, (await acceptanceSignoff(structuredClone(input)))!.identity)).toBe(true)
  for (const changed of [
    { actorId: 'another' }, { run: { ...run, version: run.version + 1 } },
    { run: { ...run, pullRequestUrl: 'https://github.com/example/a/pull/9' } },
    { reviews: [{ ...review!, id: 'another' }] }, { reviews: [{ ...review!, summary: 'Updated findings' }] },
    { reviews: [{ ...review!, feedback: [] }] },
  ]) expect(matchesAcceptanceSignoff(first!.identity, (await acceptanceSignoff({ ...input, ...changed }))?.identity)).toBe(false)
})

it('does not reuse an old answer for a changed packet, ambiguous review or unverified legacy scope', async () => {
  const input = await example()
  const { reviews: [review], bundle, artifacts } = input
  const legacy = { ...review! }
  delete legacy.contextManifest
  for (const changed of [
    { artifacts: [] }, { artifacts: [...artifacts, bundle] },
    { artifacts: [{ ...bundle, content: 'Changed after review' }] },
    { reviews: [] }, { reviews: [legacy] }, { reviews: [{ ...review!, projectId: 'other' }] },
    { reviews: [review!, { ...review!, id: 'tie' }] },
    { reviews: [{ ...review!, createdAt: '2026-11-09T09:00:00.000Z' }] },
    { reviews: [review!, { ...legacy, id: 'newer', createdAt: '2026-11-11T00:00:00.000Z' }] },
  ]) expect(await acceptanceSignoff({ ...input, ...changed })).toBeUndefined()
})
