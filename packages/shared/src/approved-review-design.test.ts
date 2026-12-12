import { expect, it } from 'vitest'
import { buildDesignRevisionIdentity } from './artifact-identity'
import {
  buildAgentReviewContext,
  createKnowledgeReviewPrompt,
  assessAgentReviewFreshness,
  runKnowledgeReviewAgent,
  createFakeAgentProvider,
} from './agent-review'
import { locateReviewMissingEvidence } from './review-grounding'
import { runs, artifacts } from './fixtures'
import type { AgentEvent, Artifact } from './domain'

async function signedPr() {
  const run = structuredClone(runs[0]!)
  const node = run.nodes.find((n) => n.kind === 'pr')!
  run.currentNodeId = node.id
  node.status = 'running'
  const gate = run.nodes.find((n) => n.id === 'n-design-gate')!
  gate.status = 'success'
  const design: Artifact = {
    ...artifacts.find((a) => a.id === 'art-design')!,
    id: 'design-v3',
    title: 'Approved rules',
    summary: 'Final wording and interactions',
    content: '改名超长提示“不能超过 200 个字符”。逐次点击两个筛选时分别校验中间状态，刷新回全部。',
  }
  gate.artifactIds = [design.id]
  const prior = { ...design, id: 'design-v2', content: 'OLD_NOT_LINKED' }
  const delivery: Artifact = {
    ...design,
    id: 'delivery',
    nodeId: node.id,
    title: 'Delivery',
    kind: 'pr',
    summary: '历史评审认为文案未定稿',
    content: '尚未发布。本次变更实现了筛选功能。',
  }
  node.artifactIds = [delivery.id]
  const event: AgentEvent = {
    id: 'web-approval',
    runId: run.id,
    nodeId: gate.id,
    kind: 'approval',
    sequence: 7,
    message: 'PRIVATE_COMMENT',
    timestamp: design.updatedAt,
    designAudit: {
      ...(await buildDesignRevisionIdentity(design)),
      version: 1,
      action: 'approved',
      actorId: 'PRIVATE_ACTOR',
    },
  }
  const input = {
    run,
    node,
    artifacts: [delivery, prior, design],
    events: [event],
    testEvidence: [],
    knowledgeChunks: [],
    knowledgeDocuments: [],
  }
  return { input, design, prior, delivery, event, gate }
}
it('keeps the PR as the sole subject and supplies only the version the prior gate signed', async () => {
  const { input, design, delivery } = await signedPr()
  const context = await buildAgentReviewContext(input)
  const prompt = createKnowledgeReviewPrompt(context)
  const data = JSON.parse(prompt.split('\n').at(-1)!)
  expect(context.subjectArtifacts.map((a) => a.id)).toEqual([delivery.id])
  expect(data.REVIEW_CRITERIA.approvedDesign).toMatchObject({ id: design.id, content: design.content })
  expect(context.manifest.approvedDesign).toMatchObject({
    status: 'included',
    artifactId: design.id,
    updatedAt: design.updatedAt,
    sequence: 7,
  })
  expect(prompt).toContain('historical objections')
  expect(prompt).toContain('missing or unexecuted verification is a gap')
  expect(prompt).not.toMatch(/PRIVATE_ACTOR|PRIVATE_COMMENT|OLD_NOT_LINKED|历史评审认为文案未定稿/)
  expect(context.subjectArtifacts[0]?.summary).toBe(delivery.summary)
  expect(prompt).toContain(delivery.content)
  expect(JSON.stringify(context.manifest)).not.toContain('刷新回全部')
  const [finding] = locateReviewMissingEvidence(
    context,
    ['Missing implementation evidence'],
    [{ index: 0, assessment: 'gap', citations: [{ sourceId: design.id, quote: '刷新回全部' }] }],
  )
  expect(finding).toMatchObject({
    assessment: 'gap',
    citations: [{ sourceId: design.id, quote: '刷新回全部' }],
  })
})

it.each([
  'stale',
  'summary',
  'wrong-run',
  'wrong-node',
  'not-approved',
  'ambiguous',
  'unlinked',
  'newer',
  'missing',
  'detached',
  'wrong-kind',
])('never lends authority to an unverifiable design (%s)', async (reason) => {
  const { input, design, event, gate } = await signedPr()
  if (reason === 'stale') design.content += 'CHANGED_AFTER_SIGNATURE'
  if (reason === 'summary') design.summary += 'CHANGED_AFTER_SIGNATURE'
  if (reason === 'wrong-run') event.runId = 'other'
  if (reason === 'wrong-node') event.nodeId = input.node.id
  if (reason === 'not-approved') gate.status = 'blocked'
  if (reason === 'ambiguous') input.artifacts.push({ ...design })
  if (reason === 'unlinked') gate.artifactIds = []
  if (reason === 'detached') input.run.edges = input.run.edges.filter((edge) => edge.source !== gate.id)
  if (reason === 'wrong-kind') event.kind = 'error'
  if (reason === 'newer')
    input.events.push({
      ...event,
      id: 'later',
      sequence: 8,
      designAudit: { ...event.designAudit!, artifactId: 'design-v4' },
    })
  if (reason === 'missing') input.events = []
  const context = await buildAgentReviewContext(input)
  expect(context.manifest.approvedDesign?.status).toBe('unverified')
  expect(createKnowledgeReviewPrompt(context)).not.toContain('刷新回全部')
  expect(context.subjectArtifacts.map((a) => a.id)).toEqual(['delivery'])
})

it('drops the whole design before truncating the PR or declaring historical questions unresolved', async () => {
  const { input, delivery } = await signedPr()
  delivery.content = '交付'.repeat(16000) + 'PR_END'
  const context = await buildAgentReviewContext(input)
  expect(context.manifest.approvedDesign?.status).toBe('omitted_budget')
  const prompt = createKnowledgeReviewPrompt(context)
  expect(prompt).toContain('PR_END')
  expect(prompt).not.toContain('刷新回全部')
})

it('invalidates a review after a same-time rewrite even when the PR package did not change', async () => {
  const { input, design } = await signedPr()
  const context = await buildAgentReviewContext(input)
  const provider = createFakeAgentProvider()
  const { review } = await runKnowledgeReviewAgent({
    context,
    provider,
    request: {
      providerId: provider.id,
      id: 'approval-check',
      runId: input.run.id,
      projectId: input.run.projectId,
      nodeId: input.node.id,
      runtime: 'electron',
      requestedBy: 'local',
    },
  })
  expect((await assessAgentReviewFreshness({ ...input, review })).status).toBe('current')
  design.content += 'Changed boundary'
  expect((await assessAgentReviewFreshness({ ...input, review })).status).toBe('stale')
})

it('requires two verifiable sides for conflicts attributed to the signed upstream design', async () => {
  const { input, design } = await signedPr()
  const context = await buildAgentReviewContext(input)
  const one = { sourceId: design.id, quote: '刷新回全部' }
  const both = [one, { sourceId: 'run-request', quote: input.run.request }]
  const result = locateReviewMissingEvidence(
    context,
    ['alone', 'both', 'third'],
    [
      { index: 0, assessment: 'conflicting_decision', citations: [one, one] },
      { index: 1, assessment: 'conflicting_decision', citations: both },
      {
        index: 2,
        assessment: 'conflicting_decision',
        citations: [...both, { sourceId: 'other', quote: 'not in this run' }],
      },
    ],
  )
  expect(result.map((d) => d.assessment)).toEqual(['unverified', 'conflicting_decision', 'unverified'])
  expect(createKnowledgeReviewPrompt(context)).toContain('exactly two')
})
