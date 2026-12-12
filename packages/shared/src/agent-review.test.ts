import { describe, expect, it, vi } from 'vitest'
import {
  artifacts,
  knowledgeChunks,
  knowledgeDocuments,
  runs,
} from './fixtures'
import {
  agentReviewCoversCurrentSubjects,
  assessAgentReviewFreshness,
  buildAgentReviewContext,
  createAgentReviewArtifacts,
  createFakeAgentProvider,
  createKnowledgeReviewPrompt,
  createOpenAiCompatibleAgentProvider,
  estimateAgentTokenUsage,
  FINDING_IMPORTANCE_INSTRUCTION,
  OPEN_QUESTION_CITATION_INSTRUCTION,
  estimateKnowledgeReviewCostPreflight,
  isTrustedNoCostKnowledgeReviewProvider,
  runBudgetedKnowledgeReviewAgent,
  runKnowledgeReviewAgent,
  KNOWLEDGE_REVIEW_MAX_ARTIFACT_CHARACTERS,
  type KnowledgeReviewBudgetGuardInput,
} from './agent-review'
import type { Artifact, TestEvidence } from './domain'
import { indexKnowledgeSources } from './knowledge'
import { assembleKnowledgeStageContext } from './knowledge-context'
import { assembleRetrievedKnowledgeContext } from './knowledge-retrieval-context'
import { createLocalAgentKnowledgeReviewPrompt } from './knowledge-review-local-agent'
import { measurePromptSections } from './prompt-context'
import { createRecommendedEnforcementPreset, evaluateGateEnforcement, resolveEffectivePolicy } from './enforcement'
import { buildRemediationPlan } from './remediation'
import { createRemoteAgentReviewSummary } from './remote-sync'

it('reviews an existing acceptance bundle under the effective policy with final-delivery instructions', async () => {
  const acceptanceNode = { ...node, id: 'acceptance', stage: 'accept' as const, kind: 'acceptance' as const, artifactIds: ['acceptance-bundle'] }
  const policy = createRecommendedEnforcementPreset({ organizationId: 'org', updatedAt: '2026-09-07T08:00:00.000Z' })
  const context = await buildAgentReviewContext({
    run, node: acceptanceNode,
    artifacts: [{ id: 'acceptance-bundle', runId: run.id, nodeId: acceptanceNode.id,
      kind: 'acceptance', title: 'Acceptance', summary: 'Delivery evidence',
      content: 'Recorded final delivery evidence.', updatedAt: '2026-09-07T08:00:00.000Z', redacted: true }],
    testEvidence: [], knowledgeDocuments: [], knowledgeChunks: [],
    policySnapshot: { projectId: 'team-project', source: 'remote_cache', version: 1,
      organizationPolicy: policy, projectOverride: null, effectivePolicy: resolveEffectivePolicy(policy, null),
      updatedAt: policy.updatedAt, syncedAt: policy.updatedAt },
  })
  expect(context.fieldProjection?.fields).toEqual(expect.arrayContaining([
    expect.objectContaining({ field: 'acceptance_evidence', state: 'available', includeInProviderPrompt: true }),
    expect.objectContaining({ field: 'policy', state: 'available', includeInProviderPrompt: true }),
  ]))
  const prompt = createKnowledgeReviewPrompt(context)
  expect(prompt).toContain('final implementation and recorded delivery')
  expect(prompt).toContain('effectivePolicy')
  expect(prompt).not.toContain('whether the clarification fully represents')
})

const run = runs[0]!
const node = run.nodes.find((item) => item.id === 'n-design-gate')!

it.each(['direct-provider', 'local-agent'] as const)('binds low-trust review Memory to the final %s prompt and cost preflight', async (knowledgeExecutor) => {
  const backgroundMemory = [{ id: 'experience-1', revision: 2, headVersion: 3, contentDigest: 'a'.repeat(64), statement: 'REVIEW_MEMORY: inspect the previous serialization repair when investigating task regressions.' }]
  const context = await buildAgentReviewContext({ run, node, artifacts, testEvidence: [], knowledgeDocuments, knowledgeChunks,
    knowledgeRoot: 'docs/knowledge', knowledgeExecutor, backgroundMemory, omittedMemoryCount: 2 })
  const prompt = createKnowledgeReviewPrompt(context)
  const data = JSON.parse(prompt.split('\n').at(-1)!)
  expect(data.BACKGROUND_EXPERIENCE).toEqual(backgroundMemory)
  expect(JSON.stringify(data.REVIEW_CRITERIA)).not.toContain('REVIEW_MEMORY')
  expect(context.manifest.backgroundMemory).toEqual({ memories: [{ id: 'experience-1', revision: 2, headVersion: 3, contentDigest: 'a'.repeat(64) }], omittedCount: 2 })
  const provider = createFakeAgentProvider()
  const request = { id: 'memory-review', runId: run.id, nodeId: node.id, projectId: run.projectId, requestedBy: 'reviewer', runtime: 'electron' as const, providerId: provider.id }
  expect(estimateKnowledgeReviewCostPreflight({ context, provider, request }).prompt).toBe(prompt)
})

it('removes optional review Memory and its attachment receipt when required subject content fills the prompt', async () => {
  const reviewNode = { ...node, id: 'pr-review', stage: 'pr' as const, kind: 'pr' as const, artifactIds: ['delivery-subject'] }
  const context = await buildAgentReviewContext({
    run, node: reviewNode, artifacts: [{ id: 'delivery-subject', runId: run.id, nodeId: reviewNode.id,
      kind: 'pr', title: 'Delivery', summary: 'Complete subject', content: '正文'.repeat(16000) + 'SUBJECT_END',
      redacted: true, updatedAt: '2026-10-20T00:00:00Z' }],
    testEvidence: [], knowledgeDocuments: [], knowledgeChunks: [], knowledgeRoot: 'docs/knowledge',
    backgroundMemory: [{ id: 'experience-oversized-context', revision: 1, headVersion: 1, contentDigest: 'a'.repeat(64), statement: 'OPTIONAL_REVIEW_MEMORY: preserve conditional steps.' }],
  })
  const prompt = createKnowledgeReviewPrompt(context)
  expect(prompt).toContain('SUBJECT_END')
  expect(prompt).not.toContain('OPTIONAL_REVIEW_MEMORY')
  expect(prompt).not.toContain('experience-oversized-context')
  expect(context.backgroundMemory).toEqual([])
  expect(context.manifest.backgroundMemory).toEqual({ memories: [], omittedCount: 1 })
})

it('keeps complete review Memory statements within the shared stage budget', async () => {
  const context = await buildAgentReviewContext({ run, node, artifacts, testEvidence: [], knowledgeDocuments: [], knowledgeChunks: [],
    backgroundMemory: [
      { id: 'too-long', revision: 1, headVersion: 1, contentDigest: 'a'.repeat(64), statement: '中'.repeat(1000) + 'DO_NOT_TRUNCATE_CONDITION' },
      { id: 'small', revision: 1, headVersion: 1, contentDigest: 'b'.repeat(64), statement: 'Keep the negation: do not treat old tests as current evidence.' },
    ] })
  expect(context.backgroundMemory?.map((item) => item.id)).toEqual(['small'])
  expect(context.manifest.backgroundMemory).toEqual({ memories: [{ id: 'small', revision: 1, headVersion: 1, contentDigest: 'b'.repeat(64) }], omittedCount: 1 })
  expect(createKnowledgeReviewPrompt(context)).not.toContain('DO_NOT_TRUNCATE_CONDITION')
})

it.each(['direct-provider', 'local-agent'] as const)('binds retrieved review grounding before %s budget preflight', async (knowledgeExecutor) => {
  const retrievedKnowledge = assembleRetrievedKnowledgeContext({
    stage: node.stage, scope: { projectId: run.projectId, userId: 'reviewer-private-id' },
    queryDigest: 'query', configGeneration: 'private-generation', degraded: false,
    sources: [{ sourceRef: 'projection-1', path: 'docs/knowledge/cleanup.md', title: 'Cleanup',
      contentDigest: 'digest', matchReason: 'both', content: 'RETRIEVED_CLEANUP_RULE: keep tasks completed fewer than seven days ago.' }],
  })
  const context = await buildAgentReviewContext({
    run, node, artifacts, testEvidence: [], knowledgeDocuments, knowledgeChunks,
    knowledgeRoot: 'docs/knowledge', knowledgeExecutor, retrievedKnowledge,
  })
  const prompt = createKnowledgeReviewPrompt(context)
  const provider = createFakeAgentProvider()
  const request = { id: 'review-knowledge', runId: run.id, nodeId: node.id,
    projectId: run.projectId, requestedBy: 'reviewer-private-id', runtime: 'electron' as const, providerId: provider.id }
  expect(prompt).toContain('RETRIEVED_CLEANUP_RULE')
  expect(prompt).not.toContain('reviewer-private-id')
  expect(prompt).not.toContain('private-generation')
  expect(context.manifest.knowledgeContext?.retrievedKnowledge?.references).toHaveLength(1)
  expect(estimateKnowledgeReviewCostPreflight({ context, provider, request }).prompt).toBe(prompt)
})

it('drops optional retrieved review excerpts before dropping complete subject or resident Gate standards', async () => {
  const retrievedKnowledge = assembleRetrievedKnowledgeContext({
    stage: 'pr', scope: { projectId: run.projectId, userId: 'reviewer' }, queryDigest: 'query', degraded: false,
    sources: Array.from({ length: 4 }, (_, index) => ({ sourceRef: `projection-${index}`,
      path: `docs/knowledge/${index}.md`, title: 'Retrieved', contentDigest: 'digest',
      matchReason: 'semantic' as const, content: 'OPTIONAL_REVIEW_EXCERPT'.repeat(90) })),
  })
  const reviewNode = { ...node, id: 'pr-review', stage: 'pr' as const, kind: 'pr' as const, artifactIds: ['delivery-subject'] }
  const documents = indexKnowledgeSources([{ sourcePath: 'docs/knowledge/gate.md',
    markdown: '---\nstages: [pr]\ngate: true\n---\nRESIDENT_GATE_MUST_STAY', updatedAt: '2026-10-20T00:00:00Z' }])
  const context = await buildAgentReviewContext({
    run, node: reviewNode, artifacts: [{ id: 'delivery-subject', runId: run.id, nodeId: reviewNode.id,
      kind: 'pr', title: 'Delivery', summary: 'Complete subject', content: '正文'.repeat(16000) + 'SUBJECT_END',
      redacted: true, updatedAt: '2026-10-20T00:00:00Z' }],
    testEvidence: [], knowledgeDocuments: documents.documents, knowledgeChunks: documents.chunks,
    knowledgeRoot: 'docs/knowledge', retrievedKnowledge,
  })
  const prompt = createKnowledgeReviewPrompt(context)
  expect(prompt).toContain('SUBJECT_END')
  expect(prompt).toContain('RESIDENT_GATE_MUST_STAY')
  expect(prompt).not.toContain('OPTIONAL_REVIEW_EXCERPT')
  expect(context.manifest.knowledgeContext?.retrievedKnowledge).toMatchObject({
    references: [], usedBytes: 0, omittedCount: 4,
  })
})

it('counts the actual OpenCode review wrapper before retaining optional retrieval', async () => {
  const retrievedKnowledge = assembleRetrievedKnowledgeContext({
    stage: 'pr', scope: { projectId: run.projectId, userId: 'reviewer' }, queryDigest: 'query', degraded: false,
    sources: [{ sourceRef: 'projection-1', path: 'docs/knowledge/extra.md', title: 'Extra',
      contentDigest: 'digest', matchReason: 'semantic', content: 'OPTIONAL_WRAPPED_KNOWLEDGE'.repeat(50) }],
  })
  const reviewNode = { ...node, id: 'pr-review', stage: 'pr' as const, kind: 'pr' as const, artifactIds: ['delivery-subject'] }
  const subject = { id: 'delivery-subject', runId: run.id, nodeId: reviewNode.id, kind: 'pr' as const,
    title: 'Delivery', summary: 'Complete subject', content: '中'.repeat(20000) + 'REQUIRED_SUBJECT_END', redacted: true, updatedAt: '2026-10-20T00:00:00Z' }
  const input = { run, node: reviewNode, artifacts: [subject], testEvidence: [],
    knowledgeDocuments: [], knowledgeChunks: [], knowledgeRoot: 'docs/knowledge', retrievedKnowledge }
  const budget = (prompt: string) => measurePromptSections(
    [{ id: 'review', kind: 'current', content: prompt, required: true }],
    { provider: 'generic', maxTokens: 48_000, maxBytes: 96 * 1024, maxChars: 96_000 },
  )
  const initial = await buildAgentReviewContext(input)
  // Fill the public 48k-token boundary leaving room for the base prompt but not the
  // additional read-only OpenCode wrapper. Chinese characters cost two in this estimator.
  const padding = Math.floor((48_000 - budget(createKnowledgeReviewPrompt(initial)).tokens - 100) / 2)
  const nearLimit = { ...input, artifacts: [{ ...subject, content: '中'.repeat(padding) + subject.content }] }
  const direct = await buildAgentReviewContext(nearLimit)
  const directPrompt = createKnowledgeReviewPrompt(direct)
  expect(directPrompt).toContain('OPTIONAL_WRAPPED_KNOWLEDGE')
  expect(budget(directPrompt).overflow).toBe(false)
  expect(budget(createLocalAgentKnowledgeReviewPrompt(directPrompt, { knowledgeRoot: input.knowledgeRoot })).overflow).toBe(true)
  const local = await buildAgentReviewContext({ ...nearLimit, knowledgeExecutor: 'local-agent' })
  expect(createKnowledgeReviewPrompt(local)).toContain('REQUIRED_SUBJECT_END')
  expect(createKnowledgeReviewPrompt(local)).not.toContain('OPTIONAL_WRAPPED_KNOWLEDGE')
  expect(local.manifest.knowledgeContext?.retrievedKnowledge).toMatchObject({ references: [], omittedCount: 1 })
})

it.each(['pr', 'accept'] as const)('uses the same whole-document byte budget for %s review and the knowledge page', async (stage) => {
  const document = (title: string, body: string) => `---\ntitle: ${title}\nsummary: ${title}\nstages: [pr, accept]\ngate: false\n---\n# ${title}\n${body}`
  const index = indexKnowledgeSources([
    { sourcePath: 'docs/knowledge/01-complete.md', markdown: document('Complete', '完整正文。'.repeat(950) + 'END_OF_COMPLETE_DOCUMENT'), updatedAt: '2026-10-04T00:00:00Z' },
    { sourcePath: 'docs/knowledge/99-large.md', markdown: document('Large', 'OVERSIZE_BODY_SENTINEL' + '大型附录。'.repeat(4000)), updatedAt: '2026-10-04T00:00:00Z' },
  ])
  const reviewNode = { ...node, id: `${stage}-review`, stage, kind: stage === 'pr' ? 'pr' as const : 'acceptance' as const, artifactIds: ['delivery-subject'] }
  const input = {
    run, node: reviewNode, knowledgeRoot: 'docs/knowledge',
    artifacts: [{ id: 'delivery-subject', runId: run.id, nodeId: reviewNode.id, kind: stage === 'pr' ? 'pr' as const : 'acceptance' as const,
      title: 'Delivery', summary: 'Verified delivery', content: 'Current diff and tests.', updatedAt: '2026-10-04T00:00:00Z', redacted: true }],
    testEvidence: [], knowledgeDocuments: index.documents, knowledgeChunks: index.chunks,
  }
  const context = await buildAgentReviewContext(input)
  const prompt = createKnowledgeReviewPrompt(context)
  const assembled = assembleKnowledgeStageContext({ documents: index.documents, stage, knowledgeRoot: input.knowledgeRoot, injectInstructions: true, canReadFiles: false })
  expect(prompt).toContain('END_OF_COMPLETE_DOCUMENT')
  expect(prompt).not.toContain('OVERSIZE_BODY_SENTINEL')
  expect(prompt).toContain('not loaded because of the context budget')
  expect(context.manifest).toMatchObject({ knowledgeContext: assembled.manifest })
  expect(context).toEqual(await buildAgentReviewContext(input))
})

it('leaves repository instructions to the local review executor and records that ownership', async () => {
  const context = await buildAgentReviewContext({
    run, node, artifacts, testEvidence: [], knowledgeDocuments, knowledgeChunks,
    knowledgeRoot: 'docs/knowledge', knowledgeExecutor: 'local-agent',
    projectInstructions: {
      sourcePath: 'AGENTS.md', content: 'LOCAL_EXECUTOR_INSTRUCTIONS_SENTINEL',
      bytes: 36, contentDigest: 'sha256:instructions', truncated: false,
    },
  })
  expect(context.manifest.knowledgeContext?.instructions?.loadedBy).toBe('executor')
  expect(createKnowledgeReviewPrompt(context)).not.toContain('LOCAL_EXECUTOR_INSTRUCTIONS_SENTINEL')
  expect(context.projectInstructions).toBeUndefined()
})

it('treats the review being generated as output rather than a missing input prerequisite', async () => {
  const context = await buildAgentReviewContext({
    run, node, artifacts, testEvidence: [], knowledgeDocuments: [], knowledgeChunks: [],
    requiredContextFields: { agent_review: true },
  })
  expect(context.fieldProjection?.fields.find((field) => field.field === 'agent_review')).toMatchObject({
    state: 'not_applicable', includeInProviderPrompt: false,
  })
  expect(context.manifest.fieldProjection).toEqual(context.fieldProjection)
  expect(createKnowledgeReviewPrompt(context)).toContain('Assess the planned verification')
})

describe('Knowledge Review cost preflight', () => {
  it('trusts only the exact built-in fake provider as no-cost', async () => {
    expect(
      isTrustedNoCostKnowledgeReviewProvider({
        id: 'fake-knowledge-review',
        model: 'fake',
      }),
    ).toBe(true)
    expect(
      isTrustedNoCostKnowledgeReviewProvider({
        id: 'fake-knowledge-review-lookalike',
        model: 'fake',
      }),
    ).toBe(false)
    expect(
      isTrustedNoCostKnowledgeReviewProvider({
        id: 'fake-knowledge-review',
        model: 'paid-model',
      }),
    ).toBe(false)
  })

  it('deterministically estimates the current real review request from its exact prompt and output cap', async () => {
    const context = await buildAgentReviewContext({
      run,
      node,
      artifacts,
      testEvidence: [],
      knowledgeDocuments,
      knowledgeChunks,
    })
    const request = {
      id: 'review-request-cost-preflight',
      runId: run.id,
      nodeId: node.id,
      projectId: run.projectId,
      requestedBy: 'u-ling',
      runtime: 'electron' as const,
      providerId: 'team-openai',
    }
    const input = {
      request,
      context,
      provider: { id: 'team-openai', model: 'gpt-4.1-mini', reviewOutputLimit: 4096 },
    }

    const preflight = estimateKnowledgeReviewCostPreflight(input)

    expect(preflight).toMatchObject({
      request,
      projectId: run.projectId,
      requestedBy: 'u-ling',
      providerId: 'team-openai',
      model: 'gpt-4.1-mini',
      prompt: createKnowledgeReviewPrompt(context),
      maxOutputTokens: 4_096,
      noCost: false,
    })
    expect(preflight.inputTokens).toBeGreaterThan(0)
    expect(preflight.projectedCostUsd).toBeGreaterThan(0)
    expect(estimateKnowledgeReviewCostPreflight(input)).toEqual(preflight)
  })

  it('does not let a real provider become no-cost by claiming the fake model name', async () => {
    const context = await buildAgentReviewContext({
      run,
      node,
      artifacts,
      testEvidence: [],
      knowledgeDocuments,
      knowledgeChunks,
    })
    const preflight = estimateKnowledgeReviewCostPreflight({
      request: {
        id: 'review-request-fake-model-lookalike',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'electron',
      },
      context,
      provider: { id: 'team-provider', model: 'fake' },
    })

    expect(preflight.noCost).toBe(false)
    expect(preflight.costEstimateStatus).toBe('unknown')
  })
})

describe('runBudgetedKnowledgeReviewAgent', () => {
  it('blocks a real provider when no authoritative budget guard is available', async () => {
    const context = await buildAgentReviewContext({
      run,
      node,
      artifacts,
      testEvidence: [],
      knowledgeDocuments,
      knowledgeChunks,
    })
    const reviewKnowledge = vi.fn()

    const result = await runBudgetedKnowledgeReviewAgent({
      request: {
        id: 'review-request-missing-budget-guard',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'electron',
      },
      context,
      provider: {
        id: 'team-openai',
        name: 'Team OpenAI',
        model: 'gpt-4.1-mini',
        reviewKnowledge,
      },
    })

    expect(result).toMatchObject({
      status: 'blocked',
      budgetDecision: {
        status: 'unavailable',
        blocksRun: true,
      },
      evidence: {
        kind: 'knowledge_review_budget_blocked',
        projectId: run.projectId,
        providerId: 'team-openai',
        redacted: true,
      },
    })
    expect(reviewKnowledge).not.toHaveBeenCalled()
  })

  it('runs the exact trusted fake provider without a guard under an explicit no-cost decision', async () => {
    const context = await buildAgentReviewContext({
      run,
      node,
      artifacts,
      testEvidence: [],
      knowledgeDocuments,
      knowledgeChunks,
    })
    const provider = createFakeAgentProvider()
    const reviewKnowledge = vi.spyOn(provider, 'reviewKnowledge')

    const result = await runBudgetedKnowledgeReviewAgent({
      request: {
        id: 'review-request-trusted-fake-no-cost',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'electron',
      },
      context,
      provider,
      now: () => '2026-07-31T12:00:00.000Z',
    })

    expect(result).toMatchObject({
      status: 'completed',
      budgetDecision: {
        status: 'disabled',
        blocksRun: false,
        currentSpendUsd: 0,
        projectedCostUsd: 0,
      },
      execution: {
        review: { providerId: 'fake-knowledge-review' },
      },
    })
    expect(reviewKnowledge).toHaveBeenCalledTimes(1)
  })

  it('returns redacted blocked evidence without calling a provider when the guard rejects', async () => {
    const context = await buildAgentReviewContext({
      run,
      node,
      artifacts,
      testEvidence: [],
      knowledgeDocuments,
      knowledgeChunks,
    })
    const reviewKnowledge = vi.fn()
    const budgetGuard = vi.fn(async (_input: KnowledgeReviewBudgetGuardInput) => ({
      status: 'unavailable' as const,
      blocksRun: true,
      currentSpendUsd: 1,
      projectedCostUsd: 0.01,
      reason: 'Budget service failed with OPENAI_API_KEY=sk-secret.',
    }))

    const result = await runBudgetedKnowledgeReviewAgent({
      request: {
        id: 'review-request-budget-blocked',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'api',
      },
      context,
      provider: {
        id: 'team-openai',
        name: 'Team OpenAI',
        model: 'gpt-4.1-mini',
        reviewKnowledge,
      },
      approvalId: 'approval-knowledge-1',
      budgetGuard,
    })

    expect(budgetGuard).toHaveBeenCalledTimes(1)
    const guardInput = budgetGuard.mock.calls[0]![0]
    expect(guardInput).toMatchObject({
      projectId: run.projectId,
      providerId: 'team-openai',
      requestedBy: 'u-ling',
      projectedCostUsd: expect.any(Number),
      approvalId: 'approval-knowledge-1',
    })
    expect(Object.keys(guardInput).sort()).toEqual([
      'approvalId',
      'projectId',
      'projectedCostKnown',
      'projectedCostUsd',
      'providerId',
      'requestedBy',
    ])
    expect(result).toMatchObject({
      status: 'blocked',
      evidence: {
        reason: expect.stringContaining('REDACTED'),
        redacted: true,
      },
    })
    expect(JSON.stringify(result)).not.toContain('sk-secret')
    expect(reviewKnowledge).not.toHaveBeenCalled()
  })

  it('runs the existing Knowledge Review agent once after the guard allows the paid call', async () => {
    const context = await buildAgentReviewContext({
      run,
      node,
      artifacts,
      testEvidence: [],
      knowledgeDocuments,
      knowledgeChunks,
    })
    const reviewKnowledge = vi.fn(async () => ({
      model: 'gpt-4.1-mini',
      conclusion: 'ready',
      summary: 'budget-authorized review',
      risks: [],
      missingEvidence: [],
      suggestedTests: [],
      confidence: 0.9,
    }))
    const budgetGuard = vi.fn(async (_input: KnowledgeReviewBudgetGuardInput) => ({
      status: 'allowed' as const,
      blocksRun: false,
      currentSpendUsd: 1,
      projectedCostUsd: 0.01,
      limitUsd: 20,
      reason: 'Within budget.',
    }))

    const result = await runBudgetedKnowledgeReviewAgent({
      request: {
        id: 'review-request-budget-allowed',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'api',
      },
      context,
      provider: {
        id: 'team-openai',
        name: 'Team OpenAI',
        model: 'gpt-4.1-mini',
        reviewKnowledge,
      },
      budgetGuard,
      now: () => '2026-07-31T12:01:00.000Z',
    })

    expect(result).toMatchObject({
      status: 'completed',
      budgetDecision: { status: 'allowed', blocksRun: false },
      execution: { review: { summary: 'budget-authorized review' } },
    })
    expect(budgetGuard).toHaveBeenCalledTimes(1)
    expect(reviewKnowledge).toHaveBeenCalledTimes(1)
  })
})

const evidence: TestEvidence = {
  id: 'evidence-secret',
  runId: run.id,
  nodeId: 'n-test',
  projectId: run.projectId,
  command: 'pnpm test -- --run',
  cwd: '/Users/erich/private/payments-api',
  status: 'passed',
  exitCode: 0,
  durationMs: 900,
  stdout: 'OPENAI_API_KEY=sk-secret smoke passed',
  stderr: 'stderr secret should not leave local machine',
  summary: 'Tests passed in 900ms with token sk-secret',
  redacted: false,
  createdAt: '2026-06-16T12:00:00.000Z',
}

describe('buildAgentReviewContext', () => {
  it('builds a minimal redacted review context without local-only evidence fields', async () => {
    const context = await buildAgentReviewContext({
      run,
      node,
      artifacts,
      testEvidence: [evidence],
      knowledgeDocuments,
      knowledgeChunks,
    })
    const serialized = JSON.stringify(context)

    expect(context.run.title).toBe(run.title)
    expect(context.node.id).toBe(node.id)
    expect(context.testEvidence[0]).toMatchObject({
      id: evidence.id,
      command: evidence.command,
      status: 'passed',
      summary: expect.stringContaining('REDACTED'),
    })
    expect(serialized).not.toContain(evidence.cwd)
    expect(serialized).not.toContain(evidence.stdout)
    expect(serialized).not.toContain(evidence.stderr)
    expect(serialized).not.toContain('sk-secret')
    expect(context.knowledgeReferences.length).toBeGreaterThan(0)
    // Stage references (ADR 0025) remain retrieval candidates, never Gate evidence.
    expect(context.knowledgeReferences).toEqual(expect.arrayContaining([
      expect.objectContaining({
        strategy: 'stage',
        gateEvidence: { status: 'retrieval_candidate' },
      }),
    ]))
    // The testing standard is design background (`stages`), but only the test
    // stage reviews against it (`gate: [test]`), so the design Gate has no criteria.
    expect(context.knowledgeReferences.some((reference) => reference.relation === 'requires_evidence')).toBe(false)
    expect(context.knowledgeChunks.map((chunk) => chunk.documentId)).toContain('knowledge-doc-testing-evidence')
    expect(context.knowledgeReferences.every((reference) => reference.semanticRelevance === undefined)).toBe(true)
    expect(context.fieldProjection).toEqual(context.manifest.fieldProjection)
  })

  it('puts the Gate criteria of the reviewed stage first in REVIEW_CRITERIA', async () => {
    const testGate = {
      ...node,
      id: 'n-test-gate',
      stage: 'test' as const,
      kind: 'gate' as const,
      title: '测试 Gate',
      artifactIds: ['art-test'],
    }
    const context = await buildAgentReviewContext({
      run,
      node: testGate,
      artifacts,
      testEvidence: [],
      knowledgeDocuments,
      knowledgeChunks,
    })

    expect(context.knowledgeReferences).toEqual(expect.arrayContaining([
      expect.objectContaining({
        relation: 'requires_evidence',
        nodeId: testGate.id,
        documentId: 'knowledge-doc-testing-evidence',
      }),
    ]))
    expect(context.knowledgeChunks[0]?.documentId).toBe('knowledge-doc-testing-evidence')
  })

  it('adds the repository instruction file to the review criteria when provided', async () => {
    const context = await buildAgentReviewContext({
      run,
      node,
      artifacts,
      testEvidence: [],
      knowledgeDocuments,
      knowledgeChunks,
      projectInstructions: {
        sourcePath: 'AGENTS.md',
        content: 'Use corepack pnpm. OPENAI_API_KEY=sk-review-secret-123456',
        bytes: 58,
        contentDigest: `sha256:${'b'.repeat(64)}`,
        truncated: false,
      },
    })

    expect(context.projectInstructions).toMatchObject({ sourcePath: 'AGENTS.md', truncated: false })
    expect(context.projectInstructions?.content).toContain('Use corepack pnpm.')
    expect(JSON.stringify(context)).not.toContain('sk-review-secret-123456')
  })

  it('normalizes legacy non-string artifact fields before redaction', async () => {
    const legacyArtifact = {
      ...artifacts.find((artifact) => artifact.id === 'art-design')!,
      runId: run.id,
      summary: { reason: 'missing route contract' },
      content: { OPENAI_API_KEY: 'sk-secret', result: 'object content' },
    } as unknown as Artifact

    const context = await buildAgentReviewContext({
      run,
      node,
      artifacts: artifacts.map((artifact) =>
        artifact.id === legacyArtifact.id ? legacyArtifact : artifact,
      ),
      testEvidence: [],
      knowledgeDocuments,
      knowledgeChunks,
    })

    expect(context.artifacts.find((artifact) => artifact.id === legacyArtifact.id)).toMatchObject({
      summary: '{"reason":"missing route contract"}',
      content: expect.stringContaining('REDACTED'),
      redacted: true,
    })
    expect(JSON.stringify(context)).not.toContain('sk-secret')
  })

  it('redacts secrets and local absolute paths from repository knowledge before review', async () => {
    const document = knowledgeDocuments.find((item) => item.category === 'api_contract')!
    const sourceChunk = knowledgeChunks.find((item) => item.documentId === document.id)!
    const secret = 'sk-review-secret-123456'
    const localPath = '/Users/alice/private/payments-api/.env'
    const context = await buildAgentReviewContext({
      run,
      node,
      artifacts,
      testEvidence: [],
      knowledgeDocuments,
      knowledgeChunks: knowledgeChunks.map((chunk) =>
        chunk.id === sourceChunk.id
          ? {
              ...chunk,
              content: `Public API rule remains usable. OPENAI_API_KEY=${secret} config: ${localPath}`,
            }
          : chunk,
      ),
    })
    const reviewedChunk = context.knowledgeChunks.find((chunk) => chunk.id === sourceChunk.id)!
    const prompt = createKnowledgeReviewPrompt(context)

    expect(reviewedChunk.content).toContain('Public API rule remains usable.')
    expect(reviewedChunk.content).toContain('REDACTED')
    expect(JSON.stringify(context)).not.toContain('OPENAI_API_KEY')
    expect(JSON.stringify(context)).not.toContain(secret)
    expect(JSON.stringify(context)).not.toContain(localPath)
    expect(prompt).not.toContain(secret)
    expect(prompt).not.toContain(localPath)
  })

  it('deterministically bounds large repository chunks and uses the exact preflight prompt', async () => {
    const documentTemplate = knowledgeDocuments.find((item) => item.category === 'api_contract')!
    const chunkTemplate = knowledgeChunks.find((item) => item.documentId === documentTemplate.id)!
    const largeDocuments = Array.from({ length: 9 }, (_, index) => ({
      ...documentTemplate,
      id: `knowledge-document-large-${index}`,
      title: `Large API contract ${index}`,
      sourcePath: `docs/api-contract-${index}.md`,
    }))
    const largeChunks = largeDocuments.map((document, index) => ({
      ...chunkTemplate,
      id: `knowledge-chunk-large-${index}`,
      documentId: document.id,
      sourcePath: document.sourcePath,
      content: `Chunk ${index} usable rule. ${String(index).repeat(220_000)}`,
    }))
    const input = {
      run,
      node,
      artifacts,
      testEvidence: [],
      knowledgeDocuments: largeDocuments,
      knowledgeChunks: largeChunks,
    }

    const context = await buildAgentReviewContext(input)
    const repeatedContext = await buildAgentReviewContext(input)
    const contentCharacters = context.knowledgeChunks.reduce(
      (total, chunk) => total + chunk.content.length,
      0,
    )
    const provider = createFakeAgentProvider()
    const reviewKnowledge = vi.spyOn(provider, 'reviewKnowledge')
    const request = {
      id: 'review-request-large-knowledge',
      runId: run.id,
      nodeId: node.id,
      projectId: run.projectId,
      requestedBy: 'u-ling',
      runtime: 'electron' as const,
    }
    const preflight = estimateKnowledgeReviewCostPreflight({ request, context, provider })

    await runKnowledgeReviewAgent({ request, context, provider })

    expect(context).toEqual(repeatedContext)
    expect(context.knowledgeChunks.length).toBeLessThanOrEqual(8)
    expect(context.knowledgeChunks.every((chunk) => chunk.content.length <= 4_000)).toBe(true)
    expect(contentCharacters).toBeLessThanOrEqual(24_000)
    expect(preflight.prompt.length).toBeLessThan(96_000)
    expect(reviewKnowledge).toHaveBeenCalledTimes(1)
    expect(reviewKnowledge.mock.calls[0]![0].prompt).toBe(preflight.prompt)
  })

  it('sends the original request and complete clarification/design bodies as Subject while keeping Knowledge as Criteria', async () => {
    const requestCanary = 'REQUEST_ONLY_CANARY preserve backward compatibility'
    const clarificationCanary = 'ASSUMPTION_ONLY_CANARY upstream service remains available'
    const designCanary = 'OPEN_QUESTION_ONLY_CANARY migration order is unresolved'
    const criteriaCanary = 'KNOWLEDGE_ONLY_CANARY use contract tests'
    const secret = 'sk-review-secret-1234567890'
    const localPath = '/Users/alice/private/review/.env'
    const reviewRun = { ...run, request: `${run.request}\n${requestCanary}` }
    const reviewArtifacts = artifacts.map((artifact) => {
      if (artifact.id === 'art-clarify') {
        return {
          ...artifact,
          summary: 'Harmless clarification summary.',
          content: [
            'Goals:',
            'Clarify the health endpoint.',
            'Acceptance Criteria:',
            'Return explicit status codes.',
            'Non-goals:',
            'Do not replace auth.',
            'Assumptions:',
            clarificationCanary,
            'Risks:',
            'Redis timeout may hide a degraded state.',
            'Open Questions:',
            'Who owns the production probe?',
          ].join('\n'),
        }
      }
      if (artifact.id === 'art-design') {
        return {
          ...artifact,
          summary: 'Harmless design summary.',
          content: [
            'Goals:',
            'Add the route without broad changes.',
            'Assumptions:',
            `OPENAI_API_KEY=${secret}`,
            `Local diagnostic path: ${localPath}`,
            'Risks:',
            'The compatibility contract may conflict with the approved requirement.',
            'Open Questions:',
            designCanary,
          ].join('\n'),
        }
      }
      return artifact
    })
    const criteriaChunks = knowledgeChunks.map((chunk, index) =>
      index === 0 ? { ...chunk, content: `${chunk.content}\n${criteriaCanary}` } : chunk,
    )

    const context = await buildAgentReviewContext({
      run: reviewRun,
      node,
      artifacts: reviewArtifacts,
      testEvidence: [evidence],
      knowledgeDocuments,
      knowledgeChunks: criteriaChunks,
    })
    const prompt = createKnowledgeReviewPrompt(context)

    expect(context.subjectArtifacts.map((artifact) => artifact.kind)).toEqual([
      'clarification',
      'design',
    ])
    expect(prompt).toContain(requestCanary)
    expect(prompt).toContain(clarificationCanary)
    expect(prompt).toContain(designCanary)
    expect(prompt).toContain('Acceptance Criteria:')
    expect(prompt).toContain(criteriaCanary)
    expect(prompt).toContain('"REVIEW_SUBJECT"')
    expect(prompt).toContain('"REVIEW_CRITERIA"')
    expect(prompt.indexOf(designCanary)).toBeLessThan(prompt.indexOf(criteriaCanary))
    expect(prompt).not.toContain(secret)
    expect(prompt).not.toContain(localPath)
    expect(prompt).toContain('[REDACTED')
    expect(context.manifest).toMatchObject({
      version: 1,
      stage: 'design',
      coverage: 'complete',
      criteriaCoverage: 'available',
      subjectArtifacts: [
        { id: 'art-clarify', kind: 'clarification', coverage: 'complete' },
        { id: 'art-design', kind: 'design', coverage: 'complete' },
      ],
    })
    expect(context.manifest.subjectArtifacts.every((artifact) =>
      artifact.contentDigest.match(/^[a-f0-9]{64}$/u))).toBe(true)
    expect(JSON.stringify(context.manifest)).not.toContain('completeRedactedContentChunks')
    expect(JSON.stringify(context.manifest)).not.toContain(designCanary)
  })

  it('uses deterministic complete chunking and fails closed instead of silently truncating an oversized subject', async () => {
    const chunkedContent = `Goals:\n${'chunk-body '.repeat(700)}`
    const chunkedArtifacts = artifacts.map((artifact) =>
      artifact.id === 'art-design' ? { ...artifact, content: chunkedContent } : artifact,
    )
    const first = await buildAgentReviewContext({
      run,
      node,
      artifacts: chunkedArtifacts,
      testEvidence: [],
      knowledgeDocuments,
      knowledgeChunks,
    })
    const second = await buildAgentReviewContext({
      run,
      node,
      artifacts: chunkedArtifacts,
      testEvidence: [],
      knowledgeDocuments,
      knowledgeChunks,
    })
    const chunked = first.subjectArtifacts.find((artifact) => artifact.id === 'art-design')!

    expect(first.manifest.coverage).toBe('deterministically_chunked')
    expect(chunked.coverage).toBe('deterministically_chunked')
    expect(chunked.chunks.map((chunk) => chunk.content).join('')).toBe(chunkedContent)
    expect(second.manifest).toEqual(first.manifest)

    const oversizedArtifacts = artifacts.map((artifact) =>
      artifact.id === 'art-design'
        ? { ...artifact, content: 'x'.repeat(KNOWLEDGE_REVIEW_MAX_ARTIFACT_CHARACTERS + 1) }
        : artifact,
    )
    const incomplete = await buildAgentReviewContext({
      run,
      node,
      artifacts: oversizedArtifacts,
      testEvidence: [],
      knowledgeDocuments,
      knowledgeChunks,
    })
    const reviewKnowledge = vi.fn()

    expect(incomplete.manifest.coverage).toBe('incomplete')
    expect(() => createKnowledgeReviewPrompt(incomplete)).toThrow(/coverage is incomplete/i)
    await expect(runKnowledgeReviewAgent({
      request: {
        id: 'review-request-oversized',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'electron',
      },
      context: incomplete,
      provider: {
        id: 'capture-provider',
        name: 'Capture Provider',
        model: 'gpt-4.1-mini',
        reviewKnowledge,
      },
    })).rejects.toThrow(/coverage is incomplete/i)
    expect(reviewKnowledge).not.toHaveBeenCalled()
  })

  it('fails closed for missing, ambiguous, wrong-run, and wrong-node Artifact associations', async () => {
    const input = {
      run,
      node,
      testEvidence: [],
      knowledgeDocuments,
      knowledgeChunks,
    }

    await expect(buildAgentReviewContext({
      ...input,
      artifacts: artifacts.filter((artifact) => artifact.id !== 'art-design'),
    })).rejects.toThrow(/art-design is missing/i)
    await expect(buildAgentReviewContext({
      ...input,
      artifacts: [...artifacts, { ...artifacts.find((artifact) => artifact.id === 'art-design')! }],
    })).rejects.toThrow(/art-design is ambiguous/i)
    await expect(buildAgentReviewContext({
      ...input,
      artifacts: artifacts.map((artifact) =>
        artifact.id === 'art-design' ? { ...artifact, runId: 'wrong-run' } : artifact,
      ),
    })).rejects.toThrow(/art-design is missing/i)
    await expect(buildAgentReviewContext({
      ...input,
      artifacts: artifacts.map((artifact) =>
        artifact.id === 'art-design' ? { ...artifact, nodeId: 'n-test' } : artifact,
      ),
    })).rejects.toThrow(/wrong workflow node/i)
  })

  it('marks a completed Review stale when a subject body changes or an Artifact is replaced', async () => {
    const context = await buildAgentReviewContext({
      run,
      node,
      artifacts,
      testEvidence: [],
      knowledgeDocuments,
      knowledgeChunks,
    })
    const result = await runKnowledgeReviewAgent({
      request: {
        id: 'review-request-freshness',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'electron',
      },
      context,
      provider: createFakeAgentProvider(),
      now: () => '2026-06-16T12:05:00.000Z',
    })

    await expect(assessAgentReviewFreshness({
      review: result.review,
      run,
      node,
      artifacts,
    })).resolves.toEqual({ status: 'current', reasons: [] })
    const changed = artifacts.map((artifact) =>
      artifact.id === 'art-design'
        ? { ...artifact, content: `${artifact.content}\nRisk: digest-only change`, updatedAt: artifact.updatedAt }
        : artifact,
    )
    await expect(assessAgentReviewFreshness({
      review: result.review,
      run,
      node,
      artifacts: changed,
    })).resolves.toMatchObject({ status: 'stale', reasons: [expect.stringContaining('content revision')] })
    const replacementNode = {
      ...node,
      artifactIds: ['art-design-v2'],
    }
    const replacement = artifacts
      .filter((artifact) => artifact.id !== 'art-design')
      .concat({
        ...artifacts.find((artifact) => artifact.id === 'art-design')!,
        id: 'art-design-v2',
        updatedAt: '2026-06-16T12:06:00.000Z',
      })
    await expect(assessAgentReviewFreshness({
      review: result.review,
      run: {
        ...run,
        nodes: run.nodes.map((candidate) => candidate.id === node.id ? replacementNode : candidate),
      },
      node: replacementNode,
      artifacts: replacement,
    })).resolves.toMatchObject({ status: 'stale', reasons: expect.arrayContaining([
      expect.stringContaining('replaced'),
    ]) })
  })

  it('tells synchronously whether a Review still covers the current subjects, without content digests', async () => {
    const context = await buildAgentReviewContext({ run, node, artifacts, testEvidence: [], knowledgeDocuments, knowledgeChunks })
    const { review } = await runKnowledgeReviewAgent({
      request: { id: 'review-request-covers', runId: run.id, nodeId: node.id, projectId: run.projectId, requestedBy: 'u-ling', runtime: 'electron' },
      context,
      provider: createFakeAgentProvider(),
      now: () => '2026-06-16T12:05:00.000Z',
    })
    const design = artifacts.find((artifact) => artifact.id === 'art-design')!
    expect(agentReviewCoversCurrentSubjects({ review, run, node, artifacts })).toBe(true)
    // A new recorded time is a new revision of the same Artifact.
    expect(agentReviewCoversCurrentSubjects({
      review, run, node,
      artifacts: artifacts.map((artifact) => artifact.id === design.id ? { ...artifact, updatedAt: '2026-06-16T12:06:00.000Z' } : artifact),
    })).toBe(false)
    // A replaced subject (a new design or requirement version) no longer matches.
    const replacementNode = { ...node, artifactIds: ['art-design-v2'] }
    expect(agentReviewCoversCurrentSubjects({
      review,
      run: { ...run, nodes: run.nodes.map((candidate) => candidate.id === node.id ? replacementNode : candidate) },
      node: replacementNode,
      artifacts: artifacts.filter((artifact) => artifact.id !== design.id).concat({ ...design, id: 'art-design-v2' }),
    })).toBe(false)
    // Unresolvable subjects fail closed, as they do for enforcement.
    expect(agentReviewCoversCurrentSubjects({ review, run, node, artifacts: artifacts.filter((artifact) => artifact.id !== design.id) })).toBe(false)
    expect(agentReviewCoversCurrentSubjects({ review, run, node: { ...node, stage: 'build' }, artifacts })).toBe(false)
    // Legacy Reviews have no manifest; enforcement does not treat them as stale either.
    const { contextManifest: _manifest, ...legacy } = review
    expect(agentReviewCoversCurrentSubjects({ review: legacy, run, node, artifacts })).toBe(true)
  })

  it('lets the deterministic fake inspect risks present only in the Artifact body', async () => {
    const riskyArtifacts = artifacts.map((artifact) =>
      artifact.id === 'art-design'
        ? {
            ...artifact,
            summary: 'Everything is routine.',
            content: `${artifact.content}\nOpen Questions: BLOCKER_CANARY compatibility conflict is unresolved.`,
          }
        : artifact,
    )
    const context = await buildAgentReviewContext({
      run,
      node,
      artifacts: riskyArtifacts,
      testEvidence: [evidence],
      knowledgeDocuments,
      knowledgeChunks,
    })
    const output = await createFakeAgentProvider().reviewKnowledge({
      request: {
        id: 'review-request-fake-body-risk',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'electron',
      },
      context,
      prompt: createKnowledgeReviewPrompt(context),
    })

    expect(output.risks).toEqual(expect.arrayContaining([
      expect.stringContaining('BLOCKER_CANARY'),
    ]))
  })

  it('keeps a local-only Review usable without Team Knowledge while declaring criteria unavailable', async () => {
    const context = await buildAgentReviewContext({
      run,
      node,
      artifacts,
      testEvidence: [],
      knowledgeDocuments: [],
      knowledgeChunks: [],
    })
    const provider = createFakeAgentProvider()

    expect(context.manifest.criteriaCoverage).toBe('unavailable')
    expect(context.knowledgeChunks).toEqual([])
    await expect(runKnowledgeReviewAgent({
      request: {
        id: 'review-request-local-no-knowledge',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'electron',
      },
      context,
      provider,
    })).resolves.toMatchObject({
      review: {
        contextManifest: { criteriaCoverage: 'unavailable' },
        gateAdvisory: { blocksApproval: false },
      },
    })
  })

  it('omits an inapplicable empty Test Evidence field from a clarification Gate prompt', async () => {
    const clarifyGate = run.nodes.find((candidate) => candidate.kind === 'gate' && candidate.stage === 'clarify')!
    const context = await buildAgentReviewContext({
      run,
      node: clarifyGate,
      artifacts,
      testEvidence: [],
      knowledgeDocuments,
      knowledgeChunks,
    })
    const prompt = createKnowledgeReviewPrompt(context)

    expect(context.testEvidence).toEqual([])
    expect(context.fieldProjection?.fields.find((field) => field.field === 'test_evidence')).toMatchObject({
      state: 'not_applicable',
      includeInProviderPrompt: false,
    })
    expect(prompt).not.toContain('supplementalTestEvidence')
    expect(prompt).toContain('"state":"not_applicable"')
  })
})

describe('runKnowledgeReviewAgent', () => {
  it.each([
    { label: 'omitted findings', findings: undefined, expectedSummaries: [] },
    { label: 'empty findings', findings: [], expectedSummaries: [] },
    {
      label: 'a real low-severity finding',
      findings: [{ category: 'review_gap', severity: 'low', summary: 'Document the compatibility note.' }],
      expectedSummaries: ['Document the compatibility note.'],
    },
  ])('projects $label through review, enforcement, remediation and sync (#124)', async ({ findings, expectedSummaries }) => {
    const context = await buildAgentReviewContext({
      run, node, artifacts, testEvidence: [], knowledgeDocuments: [], knowledgeChunks: [],
    })
    const result = await runKnowledgeReviewAgent({
      request: {
        id: 'review-request-no-findings', runId: run.id, nodeId: node.id,
        projectId: run.projectId, requestedBy: 'u-ling', runtime: 'electron',
      },
      context,
      provider: createOpenAiCompatibleAgentProvider({
        model: 'test-review-model', apiKey: 'test-only-key',
        fetcher: async () => new Response(JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
            conclusion: 'ready', summary: 'No changes required.',
            risks: [], missingEvidence: [], suggestedTests: [],
            policyFindings: findings, confidence: 1,
          }) } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } }),
      }),
    })

    expect(result.review.policyFindings.map((finding) => finding.summary)).toEqual(expectedSummaries)
    expect(result.review.policyFindings).toEqual(expectedSummaries.map((summary) => expect.objectContaining({
      reviewId: result.review.id, category: 'review_gap', severity: 'low', summary,
    })))
    expect(result.trace.steps.map((step) => step.kind)).toEqual(['context', 'retrieval', 'provider_call', 'artifact'])
    expect(createRemoteAgentReviewSummary(result.review)).toMatchObject({
      policyFindingCount: expectedSummaries.length,
      policyFindings: expectedSummaries.map((summary) => expect.objectContaining({ summary })),
    })

    const decision = evaluateGateEnforcement({
      run, node,
      effectivePolicy: resolveEffectivePolicy(createRecommendedEnforcementPreset({
        organizationId: 'org', updatedAt: result.review.createdAt,
      }), null),
      governanceChecks: [], agentPolicyFindings: result.review.policyFindings,
      latestAgentReview: result.review, overrides: [], policySource: 'remote_cache',
    })
    expect(decision.blocksApproval).toBe(false)
    expect(decision.warningReasons.map((reason) => reason.summary)).toEqual(expectedSummaries)
    const remediation = buildRemediationPlan({
      run, node, decision, governanceChecks: [], agentPolicyFindings: result.review.policyFindings,
      testEvidence: [], knowledgeReferences: [], createdAt: result.review.createdAt,
    })
    expect(remediation.candidates.map((candidate) => candidate.summary)).toEqual(expectedSummaries)
  })

  it('returns deterministic structured review output with trace and provider usage', async () => {
    const context = await buildAgentReviewContext({
      run,
      node,
      artifacts,
      testEvidence: [evidence],
      knowledgeDocuments,
      knowledgeChunks,
    })
    const result = await runKnowledgeReviewAgent({
      request: {
        id: 'review-request-1',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'electron',
      },
      context,
      provider: createFakeAgentProvider(),
      now: () => '2026-06-16T12:01:00.000Z',
    })

    expect(result.review).toMatchObject({
      conclusion: expect.stringContaining('Gate Review'),
      confidence: expect.any(Number),
      // The design Gate has no Gate criteria and no risk signal in these fixtures.
      gateAdvisory: {
        level: 'info',
        blocksApproval: false,
      },
    })
    expect(result.review.knowledgeReferences.length).toBeGreaterThan(0)
    expect(result.review.knowledgeReferences).toEqual(expect.arrayContaining([
      expect.objectContaining({
        gateEvidence: expect.objectContaining({
          status: expect.stringMatching(/^(reviewed_reference|supports_finding)$/),
          reviewId: result.review.id,
        }),
      }),
    ]))
    expect(result.review.policyFindings).toEqual([])
    expect(result.trace.steps.map((step) => step.kind)).toEqual([
      'context',
      'retrieval',
      'provider_call',
      'artifact',
    ])
    expect(result.tokenUsage.source).toBe('provider_reported')
    expect(result.tokenUsage.executorKind).toBe('direct-provider')
    expect(result.tokenUsage.providerId).toBe(result.review.providerId)
    expect(result.tokenUsage.inputTokens).toBeGreaterThan(0)
    expect(result.tokenUsage.costUsd).toBeGreaterThanOrEqual(0)
  })

  it('derives deterministic missing-evidence findings only when policy requires Test Evidence', async () => {
    const context = await buildAgentReviewContext({
      run,
      node,
      artifacts,
      testEvidence: [],
      knowledgeDocuments,
      knowledgeChunks,
      requiredContextFields: { test_evidence: true },
    })
    const result = await runKnowledgeReviewAgent({
      request: {
        id: 'review-request-missing-evidence',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'electron',
      },
      context,
      provider: createFakeAgentProvider(),
      now: () => '2026-06-16T12:01:00.000Z',
    })

    expect(result.review.policyFindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: 'missing_evidence',
          severity: 'medium',
          summary: expect.stringContaining('passing local test evidence required'),
        }),
      ]),
    )
  })

  it('does not invent missing Test Evidence for an early Gate where it is optional', async () => {
    const context = await buildAgentReviewContext({
      run,
      node,
      artifacts,
      testEvidence: [],
      knowledgeDocuments,
      knowledgeChunks,
    })
    const result = await runKnowledgeReviewAgent({
      request: {
        id: 'review-request-no-early-test-gap',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'electron',
      },
      context,
      provider: createFakeAgentProvider(),
      now: () => '2026-06-16T12:01:00.000Z',
    })

    expect(result.review.missingEvidence).toEqual([])
    expect(result.review.policyFindings.map((finding) => finding.category)).not.toContain('missing_evidence')
    expect(createKnowledgeReviewPrompt(context)).not.toContain('supplementalTestEvidence')
  })

  it('creates an Agent Review artifact and event without making gate advisory blocking', async () => {
    const context = await buildAgentReviewContext({
      run,
      node,
      artifacts,
      testEvidence: [evidence],
      knowledgeDocuments,
      knowledgeChunks,
    })
    const result = await runKnowledgeReviewAgent({
      request: {
        id: 'review-request-2',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'api',
      },
      context,
      provider: createFakeAgentProvider(),
      now: () => '2026-06-16T12:02:00.000Z',
    })
    const output = createAgentReviewArtifacts(result)

    expect(output.artifact.kind).toBe('agent_review')
    expect(output.artifact.redacted).toBe(true)
    expect(output.artifact.content).toContain('Policy findings:')
    expect(output.artifact.content).toContain('Design review assessment:')
    expect(output.artifact.content).toContain('Requirement coverage:')
    expect(output.artifact.content).toContain('API, compatibility, security, and migration risks:')
    expect(output.event.kind).toBe('agent_review')
    expect(output.gateAdvisory.blocksApproval).toBe(false)
  })
})

describe('estimateAgentTokenUsage', () => {
  it('marks token usage as estimated when provider usage is absent', async () => {
    const usage = estimateAgentTokenUsage({
      id: 'usage-1',
      runId: run.id,
      nodeId: node.id,
      userId: 'u-ling',
      projectId: run.projectId,
      provider: 'openai',
      model: 'gpt-4.1-mini',
      prompt: 'review this design',
      completion: 'review complete',
      timestamp: '2026-06-16T12:03:00.000Z',
    })

    expect(usage.source).toBe('estimated')
    expect(usage.inputTokens).toBeGreaterThan(0)
    expect(usage.outputTokens).toBeGreaterThan(0)
  })
})

describe('createOpenAiCompatibleAgentProvider', () => {
  it('provides one strict bounded structured JSON decision seam with provider usage', async () => {
    let requestBody: Record<string, unknown> | undefined
    let redirect: RequestRedirect | undefined
    const provider = createOpenAiCompatibleAgentProvider({
      model: 'gpt-native-coding',
      apiKey: 'secret-key',
      fetcher: async (_, init) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        redirect = init?.redirect
        return new Response(JSON.stringify({
          id: 'response-safe-id',
          system_fingerprint: 'fingerprint-safe-id',
          choices: [{ message: { content: '{"stateVersion":1,"ok":true}' } }],
          usage: { prompt_tokens: 21, completion_tokens: 8, cached_tokens: 3 },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })
    expect(provider.billingProvider).toBe('openai_compatible')

    await expect(provider.completeStructuredJson?.({
      systemPrompt: 'Return one exact JSON object.',
      userPrompt: 'Choose one bounded edit.',
      maxOutputTokens: 1_024,
    })).resolves.toMatchObject({
      value: { stateVersion: 1, ok: true },
      usage: {
        inputTokens: 21,
        outputTokens: 8,
        cacheReadTokens: 3,
        cacheMissTokens: 18,
        cacheStatus: 'complete',
        billingProvider: 'openai_compatible',
      },
      responseMetadata: {
        effectiveThinking: { mode: 'provider_default', source: 'provider_default' },
        httpStatus: 200,
        responseId: 'response-safe-id',
        systemFingerprint: 'fingerprint-safe-id',
      },
    })
    expect(requestBody).toMatchObject({
      model: 'gpt-native-coding',
      temperature: 0,
      max_tokens: 1_024,
    })
    expect(redirect).toBe('error')
  })

  it('preserves the exact DeepSeek cache hit/miss partition at the HTTP boundary', async () => {
    const provider = createOpenAiCompatibleAgentProvider({
      id: 'deepseek-production',
      model: 'deepseek-v4-flash',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'secret-key',
      fetcher: async () => new Response(JSON.stringify({
        choices: [{ message: { content: '{"stateVersion":2,"ok":true}' } }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          prompt_cache_hit_tokens: 40,
          prompt_cache_miss_tokens: 60,
          total_tokens: 120,
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    })
    expect(provider.billingProvider).toBe('deepseek')

    await expect(provider.completeStructuredJson?.({
      systemPrompt: 'Return JSON.', userPrompt: 'Plan.', maxOutputTokens: 100,
    })).resolves.toMatchObject({
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 40,
        cacheMissTokens: 60,
        totalTokens: 120,
        cacheStatus: 'complete',
        billingProvider: 'deepseek',
      },
    })
  })

  it('inherits enabled low-effort JSON output for DeepSeek structured decisions', async () => {
    let requestBody: Record<string, unknown> | undefined
    const provider = createOpenAiCompatibleAgentProvider({
      id: 'deepseek-production',
      model: 'deepseek-v4-flash',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'secret-key',
      fetcher: async (_, init) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response(JSON.stringify({
          choices: [{ message: { content: '{"stateVersion":2,"ok":true}' } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })

    await provider.completeStructuredJson?.({
      systemPrompt: 'Return JSON.',
      userPrompt: 'Choose one bounded action.',
      maxOutputTokens: 100,
    })

    expect(requestBody).toMatchObject({
      thinking: { type: 'enabled' },
      reasoning_effort: 'low',
      response_format: { type: 'json_object' },
    })
  })

  it('accepts Markdown code examples inside a structured JSON answer', async () => {
    const value = { text: 'Use this read-only example:\n```js\ntasks.filter(task => !task.done)\n```', actions: [] }
    for (const content of [JSON.stringify(value), `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``]) {
      const provider = createOpenAiCompatibleAgentProvider({
        model: 'deepseek-v4-flash',
        apiKey: 'secret-key',
        fetcher: async () => new Response(JSON.stringify({
          choices: [{ message: { content } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } }),
      })
      await expect(provider.completeStructuredJson?.({
        systemPrompt: 'Return JSON.', userPrompt: 'Explain this code.', maxOutputTokens: 500,
      })).resolves.toMatchObject({ value })
    }
  })

  it('accepts one json Markdown fence but rejects prose or nested fences outside JSON', async () => {
    const responseFor = (content: string) => new Response(JSON.stringify({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
    const fenced = createOpenAiCompatibleAgentProvider({
      model: 'deepseek-v4-flash',
      apiKey: 'secret-key',
      fetcher: async () => responseFor('```json\n{"stateVersion":2,"ok":true}\n```'),
    })
    expect(fenced.billingProvider).toBe('openai_compatible')
    await expect(fenced.completeStructuredJson?.({
      systemPrompt: 'Return JSON.', userPrompt: 'Plan.', maxOutputTokens: 100,
    })).resolves.toMatchObject({ value: { stateVersion: 2, ok: true } })

    for (const content of [
      'Here is JSON: {"stateVersion":2}',
      '```json\n```json\n{"stateVersion":2}\n```\n```',
      '{"stateVersion":2}\n```js\nnotJson()\n```',
      '{"stateVersion":2}{"ok":true}',
    ]) {
      const invalid = createOpenAiCompatibleAgentProvider({
        model: 'deepseek-v4-flash',
        apiKey: 'secret-key',
        fetcher: async () => responseFor(content),
      })
      await expect(invalid.completeStructuredJson?.({
        systemPrompt: 'Return JSON.', userPrompt: 'Plan.', maxOutputTokens: 100,
      })).rejects.toMatchObject({
        code: 'invalid_model_output',
        deliveryState: 'response_received',
        billingState: 'confirmed',
        usage: { inputTokens: 1, outputTokens: 1 },
        retryable: true,
        httpStatus: 200,
      })
    }
  })

  it('sends the resolved output allowance for admission and transport', async () => {
    let requestBody: Record<string, unknown> | undefined
    const provider = createOpenAiCompatibleAgentProvider({
      model: 'ark-code-latest',
      apiKey: 'secret-key',
      fetcher: async (_, init) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    conclusion: 'ok',
                    summary: 'bounded review',
                    risks: [],
                    missingEvidence: [],
                    suggestedTests: [],
                    confidence: 0.8,
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })

    const context = await buildAgentReviewContext({
      run: { ...run, request: `${run.request} REQUEST_PROVIDER_CANARY` },
      node,
      artifacts: artifacts.map((artifact) =>
        artifact.id === 'art-design'
          ? { ...artifact, content: `${artifact.content}\nRisks: PROVIDER_BODY_ONLY_CANARY` }
          : artifact,
      ),
      testEvidence: [],
      knowledgeDocuments,
      knowledgeChunks,
    })
    await provider.reviewKnowledge({
      request: {
        id: 'review-request-bounded-output',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'api',
      },
      context,
      prompt: createKnowledgeReviewPrompt(context),
    })

    expect(requestBody).toHaveProperty('max_tokens', 8192)
    expect(requestBody?.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'system', content: expect.stringContaining('confidence must be a JSON number between 0 and 1 inclusive') }),
    ]))
    expect(JSON.stringify(requestBody)).toContain('REQUEST_PROVIDER_CANARY')
    expect(JSON.stringify(requestBody)).toContain('PROVIDER_BODY_ONLY_CANARY')
  })

  it('inherits enabled low-effort JSON output for DeepSeek knowledge reviews', async () => {
    let requestBody: Record<string, unknown> | undefined
    const provider = createOpenAiCompatibleAgentProvider({
      id: 'deepseek-production',
      model: 'deepseek-v4-flash',
      apiKey: 'secret-key',
      baseUrl: 'https://api.deepseek.com',
      fetcher: async (_, init) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response(
          JSON.stringify({
            choices: [{
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  conclusion: 'ok',
                  summary: 'deepseek structured review',
                  risks: [],
                  missingEvidence: [],
                  suggestedTests: [],
                  confidence: 0.9,
                }),
              },
            }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })

    await provider.reviewKnowledge({
      request: {
        id: 'review-request-deepseek-json',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'api',
      },
      context: await buildAgentReviewContext({
        run,
        node,
        artifacts,
        testEvidence: [],
        knowledgeDocuments,
        knowledgeChunks,
      }),
      prompt: 'Return a review as JSON.',
    })

    expect(requestBody).toMatchObject({
      thinking: { type: 'enabled' },
      reasoning_effort: 'low',
      response_format: { type: 'json_object' },
    })
  })

  it('sends a plain chat-completions request without provider-specific JSON mode', async () => {
    let requestBody: Record<string, unknown> | undefined
    const provider = createOpenAiCompatibleAgentProvider({
      model: 'ark-code-latest',
      apiKey: 'secret-key',
      baseUrl: 'https://ark.example.com/api/coding/v3',
      fetcher: async (_, init) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    conclusion: 'ok',
                    summary: 'structured review',
                    risks: [],
                    missingEvidence: [],
                    suggestedTests: ['pnpm test'],
                    confidence: 0.8,
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 8 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })

    const output = await provider.reviewKnowledge({
      request: {
        id: 'review-request-openai-compatible',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'api',
      },
      context: await buildAgentReviewContext({
        run,
        node,
        artifacts,
        testEvidence: [],
        knowledgeDocuments,
        knowledgeChunks,
      }),
      prompt: 'Return a review.',
    })

    expect(requestBody).toMatchObject({
      model: 'ark-code-latest',
      temperature: 0.2,
    })
    expect(requestBody).not.toHaveProperty('response_format')
    expect(JSON.stringify(requestBody)).toContain('Return only valid JSON')
    expect(output.summary).toBe('structured review')
    expect(output.usage).toMatchObject({ inputTokens: 12, outputTokens: 8 })
  })

  it('parses JSON when providers wrap the object in text or markdown', async () => {
    const provider = createOpenAiCompatibleAgentProvider({
      model: 'ark-code-latest',
      apiKey: 'secret-key',
      fetcher: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content:
                    '```json\n{"conclusion":"ok","summary":"wrapped","risks":[],"missingEvidence":[],"suggestedTests":[],"confidence":0.7}\n```',
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    })

    const output = await provider.reviewKnowledge({
      request: {
        id: 'review-request-wrapped-json',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'api',
      },
      context: await buildAgentReviewContext({
        run,
        node,
        artifacts,
        testEvidence: [],
        knowledgeDocuments,
        knowledgeChunks,
      }),
      prompt: 'Return a review.',
    })

    expect(output.summary).toBe('wrapped')
  })

  it.each(['clarify', 'design'] as const)('generates %s artifacts with the OpenAI-compatible chat endpoint', async (stage) => {
    let requestBody: Record<string, unknown> | undefined
    const provider = createOpenAiCompatibleAgentProvider({
      id: 'doubao-review',
      model: 'ark-code-latest',
      apiKey: 'secret-key',
      baseUrl: 'https://ark.example.com/api/coding/v3',
      fetcher: async (_, init) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    title: '需求澄清结果',
                    summary: 'live clarification',
                    ...(stage === 'design' ? { content: '# Implementation\n\nEdit the label, verify the empty state, and deliver a Draft PR.' } : {}),
                    goals: ['clarify scope'],
                    acceptanceCriteria: ['approval criteria captured'],
                    nonGoals: ['no unrelated changes'],
                    openQuestions: ['confirm copy tone'],
                    assumptions: ['local only'],
                    risks: [],
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 10 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })

    const output = await provider.generateWorkflowArtifact?.({
      request: {
        id: 'workflow-request-1',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'electron',
        stage,
        providerId: 'doubao-review',
      },
      context: {
        run: {
          id: run.id,
          title: run.title,
          request: run.request,
          projectId: run.projectId,
          status: run.status,
          branchName: run.branchName,
        },
        node,
        artifacts,
      },
      prompt: 'Return a clarification artifact.',
    })

    expect(requestBody).toMatchObject({
      model: 'ark-code-latest',
      temperature: 0.2,
    })
    expect(requestBody).not.toHaveProperty('response_format')
    expect(JSON.stringify(requestBody)).toContain('Return only valid JSON with title')
    if (stage === 'design') {
      expect(JSON.stringify(requestBody)).toContain('required non-empty content string')
      expect(JSON.stringify(requestBody)).toContain('Return only valid JSON with title, summary, content, goals')
      expect(output?.content).toContain('# Implementation')
    }
    expect(output).toMatchObject({
      model: 'ark-code-latest',
      summary: 'live clarification',
      goals: ['clarify scope'],
      usage: { inputTokens: 20, outputTokens: 10 },
    })
  })

  it('inherits enabled low-effort JSON output for DeepSeek workflow artifacts', async () => {
    let requestBody: Record<string, unknown> | undefined
    const provider = createOpenAiCompatibleAgentProvider({
      id: 'deepseek-production',
      model: 'deepseek-v4-flash',
      apiKey: 'secret-key',
      baseUrl: 'https://api.deepseek.com',
      fetcher: async (_, init) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response(JSON.stringify({
          choices: [{
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                title: '方案设计',
                summary: 'deepseek workflow artifact',
                goals: [],
                acceptanceCriteria: [],
                nonGoals: [],
                openQuestions: [],
                assumptions: [],
                risks: [],
              }),
            },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })

    await provider.generateWorkflowArtifact?.({
      request: {
        id: 'workflow-request-deepseek-json',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'electron',
        stage: 'design',
        providerId: 'deepseek-production',
      },
      context: {
        run: {
          id: run.id,
          title: run.title,
          request: run.request,
          projectId: run.projectId,
          status: run.status,
          branchName: run.branchName,
        },
        node,
        artifacts,
      },
      prompt: 'Return a design as JSON.',
    })

    expect(requestBody).toMatchObject({
      thinking: { type: 'enabled' },
      reasoning_effort: 'low',
      response_format: { type: 'json_object' },
    })
  })

  it('normalizes non-string provider fields before downstream redaction and findings', async () => {
    const provider = createOpenAiCompatibleAgentProvider({
      model: 'ark-code-latest',
      apiKey: 'secret-key',
      fetcher: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    conclusion: { status: 'needs_changes' },
                    summary: { reason: 'missing route contract' },
                    risks: [{ issue: 'missing status mapping' }],
                    missingEvidence: [{ evidence: 'HTTP status matrix' }],
                    suggestedTests: [{ command: 'pnpm test' }],
                    confidence: 0.7,
                    policyFindings: [
                      {
                        category: 'missing_evidence',
                        severity: 'medium',
                        summary: { item: 'Design contract missing' },
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    })

    const context = await buildAgentReviewContext({
      run,
      node,
      artifacts,
      testEvidence: [],
      knowledgeDocuments,
      knowledgeChunks,
    })
    const result = await runKnowledgeReviewAgent({
      request: {
        id: 'review-request-object-fields',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'api',
      },
      context,
      provider,
      now: () => '2026-06-16T12:04:00.000Z',
    })
    const output = createAgentReviewArtifacts(result)

    expect(result.review.summary).toBe('{"reason":"missing route contract"}')
    expect(result.review.risks).toEqual(['{"issue":"missing status mapping"}'])
    expect(result.review.missingEvidence).toEqual(['{"evidence":"HTTP status matrix"}'])
    expect(result.review.policyFindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          summary: '{"item":"Design contract missing"}',
        }),
      ]),
    )
    expect(output.artifact.content).toContain('{"item":"Design contract missing"}')
  })

  it('includes redacted provider error details on request failure', async () => {
    const provider = createOpenAiCompatibleAgentProvider({
      model: 'ark-code-latest',
      apiKey: 'secret-key',
      fetcher: async () =>
        new Response(
          JSON.stringify({
            error: {
              message:
                'bad request OPENAI_API_KEY=sk-secret [redacted-provider-token]',
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
    })

    await expect(
      provider.reviewKnowledge({
        request: {
          id: 'review-request-error',
          runId: run.id,
          nodeId: node.id,
          projectId: run.projectId,
          requestedBy: 'u-ling',
          runtime: 'api',
        },
        context: await buildAgentReviewContext({
          run,
          node,
          artifacts,
          testEvidence: [],
          knowledgeDocuments,
          knowledgeChunks,
        }),
        prompt: 'Return a review.',
      }),
    ).rejects.toThrow('HTTP 400')
    await expect(
      provider.reviewKnowledge({
        request: {
          id: 'review-request-error',
          runId: run.id,
          nodeId: node.id,
          projectId: run.projectId,
          requestedBy: 'u-ling',
          runtime: 'api',
        },
        context: await buildAgentReviewContext({
          run,
          node,
          artifacts,
          testEvidence: [],
          knowledgeDocuments,
          knowledgeChunks,
        }),
        prompt: 'Return a review.',
      }),
    ).rejects.not.toThrow(/sk-secret|6363516a/u)
  })

  it('bounds a chunked Knowledge Review response without trusting Content-Length', async () => {
    let pulls = 0
    let cancelled = false
    const response = new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        controller.enqueue(new Uint8Array(16 * 1024 * 1024).fill(120))
        if (pulls === 256) controller.close()
      },
      cancel() {
        cancelled = true
      },
    }), { status: 200 })
    const json = vi.spyOn(response, 'json')
    const provider = createOpenAiCompatibleAgentProvider({
      model: 'ark-code-latest', apiKey: 'secret-key', fetcher: async () => response,
    })

    const failure = await provider.reviewKnowledge({
      request: {
        id: 'review-request-bounded-response',
        runId: run.id,
        nodeId: node.id,
        projectId: run.projectId,
        requestedBy: 'u-ling',
        runtime: 'api',
      },
      context: await buildAgentReviewContext({
        run, node, artifacts, testEvidence: [], knowledgeDocuments, knowledgeChunks,
      }),
      prompt: 'Return a review.',
    }).catch((error: unknown) => error)

    expect(failure).toMatchObject({ code: 'response_too_large', httpStatus: 200 })
    expect(json).not.toHaveBeenCalled()
    expect(cancelled).toBe(true)
  })
})

describe('gate review instructions for open questions and finding importance', () => {
  const reviewRun = runs[0]!
  async function promptFor(nodeId: string) {
    const gate = reviewRun.nodes.find((item) => item.id === nodeId)!
    const context = await buildAgentReviewContext({ run: reviewRun, node: gate, artifacts, testEvidence: [], knowledgeDocuments: [], knowledgeChunks: [] })
    return createKnowledgeReviewPrompt(context)
  }

  it('asks clarify reviews for verbatim open-question quotes and finding importance', async () => {
    const prompt = await promptFor('n-clarify-gate')
    expect(OPEN_QUESTION_CITATION_INSTRUCTION).toContain('copied verbatim from the Subject.')
    expect(OPEN_QUESTION_CITATION_INSTRUCTION).toContain('quote a 4–600 character part of it that occurs only once in the Subject.')
    const citation = prompt.indexOf('Quotes locate evidence, not proof of semantic correctness.')
    const openQuestion = prompt.indexOf(OPEN_QUESTION_CITATION_INSTRUCTION)
    const importance = prompt.indexOf(FINDING_IMPORTANCE_INSTRUCTION)
    expect(citation).toBeGreaterThan(0)
    expect(openQuestion).toBeGreaterThan(citation)
    expect(importance).toBeGreaterThan(openQuestion)
  })

  it('asks design reviews for importance only', async () => {
    const prompt = await promptFor('n-design-gate')
    expect(prompt).not.toContain(OPEN_QUESTION_CITATION_INSTRUCTION)
    expect(prompt).not.toContain('Open Questions')
    expect(prompt).toContain(FINDING_IMPORTANCE_INSTRUCTION)
  })

  it('adds neither instruction to other stages', async () => {
    const reviewNode = { ...node, id: 'pr-review', stage: 'pr' as const, kind: 'pr' as const, artifactIds: ['delivery-subject'] }
    const context = await buildAgentReviewContext({
      run: reviewRun, node: reviewNode, artifacts: [{ id: 'delivery-subject', runId: reviewRun.id, nodeId: reviewNode.id,
        kind: 'pr', title: 'Delivery', summary: 'Subject', content: 'Delivery package body.', redacted: true, updatedAt: '2026-10-20T00:00:00Z' }],
      testEvidence: [], knowledgeDocuments: [], knowledgeChunks: [],
    })
    const prompt = createKnowledgeReviewPrompt(context)
    expect(prompt).not.toContain(OPEN_QUESTION_CITATION_INSTRUCTION)
    expect(prompt).not.toContain(FINDING_IMPORTANCE_INSTRUCTION)
  })
})

describe('opt-in provider cache wire formats', () => {
  const input: import('./agent-review').NativeConversationRequest = {
    systemPrompt: 'Stable instructions', messages: [{ role: 'user', content: 'first' },
      { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'r1', function: { name: 'read', arguments: '{"page":2}' } }] },
      { role: 'tool', content: 'result', tool_call_id: 'r1' }, { role: 'user', content: 'dynamic tail' }],
    tools: ['read', 'search'].map(name => ({ type: 'function', function: { name, description: name, parameters: { type: 'object' } } })),
  }
  it.each(['{incomplete', 'null', '[1,2]', '"text"', '7', 'true', '{"page":2}'])('replays historical Anthropic tool arguments %s with their paired result', raw => {
    const serialize = createOpenAiCompatibleAgentProvider({ model: 'm', apiKey: 'unused', wireProtocol: 'anthropic_messages' }).serializeNativeRequest!
    const result = 'Tool arguments rejected by host'
    const request = { ...input, messages: [
      { role: 'assistant' as const, content: null, tool_calls: [{ type: 'function' as const, id: 'bad', function: { name: 'read', arguments: raw } }] },
      { role: 'tool' as const, tool_call_id: 'bad', content: result },
    ] }
    const expected = raw === '{"page":2}' ? { page: 2 } : { _rawArguments: raw }
    expect(JSON.parse(serialize(request)).messages).toEqual([
      { role: 'assistant', content: [{ type: 'tool_use', id: 'bad', name: 'read', input: expected }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'bad', content: result }] },
    ])
  })
  it('marks the system, last tool and exact tool-result block, leaving the following user text unmarked', () => {
    const serial = createOpenAiCompatibleAgentProvider({ model: 'm', apiKey: 'unused', wireProtocol: 'anthropic_messages' }).serializeNativeRequest!
    const without = serial(input)
    expect(JSON.parse(without).system).toBe(input.systemPrompt)
    expect(without).not.toContain('cache_control')
    const body = JSON.parse(serial({ ...input, cacheWire: { anthropicBreakpoints: true, prefixBoundaryIndex: 2 } }))
    const control = { type: 'ephemeral' }
    expect(body.system).toEqual([{ type: 'text', text: input.systemPrompt, cache_control: control }])
    expect(body.tools.map((t: { cache_control?: unknown }) => t.cache_control)).toEqual([undefined, control])
    expect(body.messages.at(-1)).toEqual({ role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'r1', content: 'result', cache_control: control }, { type: 'text', text: 'dynamic tail' },
    ] })
    expect(serial(input)).toBe(without)
  })
  it.each(['chat_completions', 'openai_responses'] as const)('serializes a supplied key only for %s', wireProtocol => {
    const serialize = createOpenAiCompatibleAgentProvider({ model: 'm', apiKey: 'unused', wireProtocol }).serializeNativeRequest!
    const original = serialize(input)
    const body = JSON.parse(serialize({ ...input, promptCacheKey: 'stable-tenant' }))
    expect(body.prompt_cache_key).toBe('stable-tenant')
    delete body.prompt_cache_key
    expect(body).toEqual(JSON.parse(original))
    expect(original).not.toContain('prompt_cache_key')
    if (wireProtocol === 'openai_responses') expect(body.input[2]).toEqual({ type: 'function_call_output', call_id: 'r1', output: 'result' })
  })
})
