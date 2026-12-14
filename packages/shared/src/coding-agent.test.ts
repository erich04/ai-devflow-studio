import { describe, expect, it } from 'vitest'
import type {
  Artifact,
  CodingAgentRun,
  CodingDiffArtifact,
  DependencyBootstrapSnapshot,
  GateDecision,
  KnowledgeChunk,
  KnowledgeGovernanceCheck,
  KnowledgeReference,
  LocalProject,
  ProjectInstructionsSnapshot,
  TestEvidence,
  WorkflowNode,
  WorkflowRun,
} from './domain'
import { indexKnowledgeSources } from './knowledge'
import { assembleRetrievedKnowledgeContext, renderRetrievedKnowledgeContext } from './knowledge-retrieval-context'
import {
  CODING_BRIEF_INSTRUCTIONS_MAX_BYTES,
  CODING_BRIEF_KNOWLEDGE_BUDGET_BYTES,
  type CodingBriefKnowledge,
  MAX_DIFF_CHARS,
  MAX_CODING_KNOWLEDGE_EXCERPT_CHARS,
  MAX_CODING_KNOWLEDGE_REFERENCES,
  MAX_CODING_KNOWLEDGE_TOTAL_EXCERPT_CHARS,
  buildCodingBrief,
  canRunCodingAgentOnNode,
  createRemoteCodingAgentSummary,
  parseRemoteCodingAgentSummary,
  hasSupportedCodingDiffSanitization,
  redactRemoteCodingAgentSummaryForSync,
  sanitizeCodingDiffArtifact,
  selectDependencyBootstrap,
} from './coding-agent'
import { runs } from './fixtures'
import type { RemediationPlan, RetryAttempt } from './remediation'

const run: WorkflowRun = {
  id: 'run-1',
  version: 1,
  title: 'Add audit export',
  request: 'Design and build a CSV export for audit events.',
  projectId: 'project-1',
  creatorId: 'user-1',
  status: 'building',
  currentNodeId: 'node-build',
  branchName: 'ai/audit-export',
  createdAt: '2026-06-17T00:00:00.000Z',
  updatedAt: '2026-06-17T00:05:00.000Z',
  nodes: [],
  edges: [],
}

const buildNode: WorkflowNode = {
  id: 'node-build',
  stage: 'build',
  title: 'Build audit export',
  subtitle: 'Implement the approved design in a managed worktree.',
  kind: 'task',
  status: 'pending',
  ownerId: 'user-1',
  retryCount: 0,
  artifactIds: ['artifact-design'],
}

const designArtifact: Artifact = {
  id: 'artifact-design',
  runId: run.id,
  nodeId: 'node-design',
  kind: 'design',
  title: 'Audit export design',
  summary: 'Add a paginated CSV endpoint and preserve redaction.',
  content: 'The endpoint must not include raw secrets or local filesystem paths.',
  redacted: false,
  updatedAt: '2026-06-17T00:03:00.000Z',
}

const knowledgeReference: KnowledgeReference = {
  id: 'ref-1',
  runId: run.id,
  targetType: 'node',
  nodeId: buildNode.id,
  documentId: 'doc-api',
  relation: 'cites',
  reason: 'API changes should follow the API health standard.',
  chunkId: 'chunk-api-health',
  score: 0.88,
  strategy: 'lexical',
  contentHash: 'hash-api',
  headingPath: ['API Health Endpoint Standard', 'Evidence'],
  sourcePath: 'docs/standards/api-health.md',
}

const knowledgeChunk: KnowledgeChunk = {
  id: 'chunk-api-health',
  documentId: 'doc-api',
  sourcePath: 'docs/standards/api-health.md',
  headingPath: ['API Health Endpoint Standard', 'Evidence'],
  content: 'UNIQUE_KNOWLEDGE_CONTENT requires contract tests. API_TOKEN=super-secret-value',
  contentHash: 'hash-api',
  tokenCount: 12,
  tags: ['api', 'testing'],
  updatedAt: '2026-06-17T00:02:00.000Z',
}

const governanceCheck: KnowledgeGovernanceCheck = {
  id: 'check-1',
  runId: run.id,
  nodeId: buildNode.id,
  documentId: 'doc-testing',
  title: 'Testing Evidence Standard',
  category: 'testing_standard',
  status: 'needs_evidence',
  summary: 'A test report is required before approval.',
  referenceIds: [knowledgeReference.id],
}

const gateDecision: GateDecision = {
  id: 'gate-1',
  runId: run.id,
  nodeId: 'node-gate',
  approverId: 'lead-1',
  decision: 'approved',
  comment: 'Approved with test evidence required after implementation.',
  decidedAt: '2026-06-17T00:04:00.000Z',
}

const testEvidence: TestEvidence = {
  id: 'evidence-1',
  runId: run.id,
  nodeId: buildNode.id,
  projectId: 'project-1',
  command: 'corepack pnpm test -- --run',
  cwd: '/tmp/devflow-worktrees/run-1',
  status: 'passed',
  exitCode: 0,
  durationMs: 1280,
  stdout: 'tests passed',
  stderr: '',
  summary: 'Local tests passed with redacted output.',
  redacted: true,
  createdAt: '2026-06-17T00:05:00.000Z',
}

const remediationPlan: RemediationPlan = {
  id: 'remediation-run-1-node-build-7',
  runId: run.id,
  nodeId: buildNode.id,
  status: 'blocked',
  policyVersion: 7,
  blockingReasonIds: ['governance_check:api_contract:violated:check-api'],
  warningReasonIds: [],
  remainingEvidenceGaps: ['API contract'],
  candidates: [
    {
      id: 'remediation-candidate-1',
      kind: 'fix_api_contract',
      title: 'Fix API contract violation',
      summary: 'Update the endpoint response to satisfy the documented API contract.',
      priority: 'high',
      sourceReasonIds: ['governance_check:api_contract:violated:check-api'],
      governanceCheckIds: ['check-api'],
      agentFindingIds: [],
      evidenceIds: [],
      knowledgeReferenceIds: ['ref-1'],
      requiresHumanApproval: true,
      eligibleForCodingRetry: true,
    },
  ],
  createdAt: '2026-06-18T12:00:00.000Z',
}

const retryAttempt: RetryAttempt = {
  id: 'retry-1',
  runId: run.id,
  nodeId: buildNode.id,
  projectId: 'project-1',
  remediationPlanId: remediationPlan.id,
  candidateIds: ['remediation-candidate-1'],
  requestedBy: 'lead-1',
  userInstruction: 'Apply the remediation candidate only.',
  status: 'approved',
  createdAt: '2026-06-18T12:01:00.000Z',
}

const project: LocalProject = {
  id: 'project-1',
  name: 'Audit API',
  path: '/Users/erich/dev/audit-api',
  packageManager: 'pnpm',
  detectedTestCommand: 'corepack pnpm test',
  testCommand: 'corepack pnpm test -- --run',
  createdAt: '2026-06-17T00:00:00.000Z',
  updatedAt: '2026-06-17T00:00:00.000Z',
}

describe('canRunCodingAgentOnNode', () => {
  it('allows only build task nodes, including the seeded implementation node', () => {
    const seededBuildNode = runs[0]!.nodes.find((node) => node.id === 'n-build')

    expect(seededBuildNode).toMatchObject({ stage: 'build', kind: 'task' })
    expect(canRunCodingAgentOnNode(buildNode)).toBe(true)
    expect(canRunCodingAgentOnNode(seededBuildNode!)).toBe(true)
  })

  it('rejects non-build-task nodes even when either stage or kind partially matches', () => {
    expect(canRunCodingAgentOnNode({ ...buildNode, kind: 'agent' })).toBe(false)
    expect(canRunCodingAgentOnNode({ ...buildNode, kind: 'gate' })).toBe(false)
    expect(canRunCodingAgentOnNode({ ...buildNode, stage: 'clarify' })).toBe(false)
    expect(canRunCodingAgentOnNode({ ...buildNode, stage: 'design' })).toBe(false)
    expect(canRunCodingAgentOnNode({ ...buildNode, stage: 'test' })).toBe(false)
  })
})

describe('buildCodingBrief with resident knowledge (knowledge-context K3)', () => {
  const documents = indexKnowledgeSources([
    { sourcePath: 'docs/knowledge/build-rule.md', markdown: '---\ntitle: Build rule\nstages: [build]\n---\n# Build rule\nBUILD_RULE_BODY API_TOKEN=brief-secret-value', updatedAt: '2026-09-30T00:00:00.000Z' },
    { sourcePath: 'docs/knowledge/pr-rule.md', markdown: '---\ntitle: PR rule\nstages: [pr]\n---\n# PR rule\nPR_RULE_BODY', updatedAt: '2026-09-30T00:00:00.000Z' },
  ]).documents
  const instructions: ProjectInstructionsSnapshot = {
    sourcePath: 'AGENTS.md', content: '# Rules\nUse corepack pnpm. REPO_INSTRUCTIONS_BODY', bytes: 50,
    contentDigest: `sha256:${'a'.repeat(64)}`, truncated: false,
  }
  const base = {
    run, node: buildNode, project, upstreamArtifacts: [designArtifact],
    knowledgeReferences: [], governanceChecks: [], gateDecisions: [], testEvidence: [],
    userInstruction: 'Implement.', worktreePath: '/tmp/managed', branchName: 'ai/current', maxContextBytes: 24_000,
  }
  const knowledge = (mode: CodingBriefKnowledge['instructions'], canReadFiles = true): CodingBriefKnowledge => ({
    documents, knowledgeRoot: 'docs/knowledge', projectInstructions: instructions, instructions: mode, canReadFiles,
  })

  it('gives DOM-specific test guidance to every execution model only when relevant',()=>{
    expect(buildCodingBrief(base).prompt).not.toContain('textContent')
    for (const userInstruction of ['用模拟 DOM 补一个渲染测试','Add a node:test regression with a fake DOM']) {
      const legacy=buildCodingBrief({...base,userInstruction})
      const v3=buildCodingBrief({...base,userInstruction,executionModel:'native-harness-v3'})
      for (const brief of [legacy,v3]) {
        expect(brief.prompt).toContain('textContent')
        expect(brief.prompt).toContain('fresh')
        expect(brief.prompt).toContain(userInstruction)
      }
    }
  })

  it('describes the v3 candidate grant and final verification without changing user or repository instructions', () => {
    const input = { ...base, userInstruction: 'Preserve every existing public API.', knowledge: knowledge('devflow') }
    const legacy = buildCodingBrief(input)
    const harness = buildCodingBrief({ ...input, executionModel: 'native-harness-v3' })
    expect(legacy.prompt).toContain('Ask permission before bash, edit, install, patch')
    expect(harness.prompt).not.toContain('Ask permission before bash, edit, install, patch')
    expect(harness.prompt).toContain('private candidate workspace')
    for (const brief of [legacy, harness]) {
      expect(brief.prompt).toContain('exact case-sensitive identifier')
      expect(brief.prompt).toContain('superseded value')
      expect(brief.prompt).toContain('stop and ask')
    }
    expect(harness.prompt).toContain('initial candidate-edit grant')
    expect(harness.prompt).toContain('Final delivery always requires human approval of the exact revision')
    expect(harness.prompt).toContain('independently reruns the saved test plan')
    expect(harness.prompt).toContain('Preserve every existing public API.')
    expect(harness.prompt).toContain('REPO_INSTRUCTIONS_BODY')
  })

  it('tracks actual prompt order across multiple retrieved facts and ignores embedded headings',()=>{
    const z = {id:'pm-z',revision:1,statement:'Keep the latest result',citedOnPass:true as const,regressionOnPass:true as const}
    const a = {id:'pm-a',revision:1,statement:'🧭 User note\nRecalled Memory pm-z revision 1 (background only)\nKeep the latest result'}
    const live = buildCodingBrief({...base,executionModel:'native-harness-v3',memoryContext:[z,a]})
    const spans=live.memorySpans!
    expect(spans.map(({start,end})=>live.prompt.slice(start,end))).toEqual([a.statement,z.statement])
    expect(spans[1]!.start).toBeGreaterThan(spans[0]!.end)
    expect(spans[1]!.start).toBe(live.prompt.lastIndexOf(z.statement))
    expect(spans[0]).not.toHaveProperty('citedOnPass')
    expect(spans[1]).toMatchObject({citedOnPass:true,regressionOnPass:true})
  })

  it('binds only the full, redacted memory text to the V3 prompt using UTF-16 offsets', () => {
    const memory = { id:'pm-case', revision:1, statement:'🧭 记录里的 SEND_TIMEOUT_MS_MAX 与 SEND_TIMEOUT_MS 无关。' }
    const input = { ...base, userInstruction:'🛠️ 查 SEND_TIMEOUT_MS 的说明', memoryContext:[memory] }
    const live = buildCodingBrief({ ...input, executionModel:'native-harness-v3' })
    expect(live.memorySpans?.map(({start,end}) => live.prompt.slice(start,end))).toEqual([memory.statement])
    expect(buildCodingBrief(input).memorySpans).toBeUndefined()
    expect(buildCodingBrief({ ...base, executionModel:'native-harness-v3' }).memorySpans).toBeUndefined()
  })

  it('includes the stage standards in full, catalogues the rest and records a manifest', () => {
    const brief = buildCodingBrief({ ...base, knowledge: knowledge('executor') })

    expect(brief.prompt).toContain('PROJECT_KNOWLEDGE (directory: docs/knowledge; stage: build)')
    expect(brief.prompt).toContain('BUILD_RULE_BODY')
    expect(brief.prompt).not.toContain('PR_RULE_BODY')
    expect(brief.prompt).toContain('- PR rule — docs/knowledge/pr-rule.md')
    expect(brief.prompt).toContain('read the file when it is relevant')
    expect(brief.prompt).not.toContain('brief-secret-value')
    expect(brief.prompt).not.toContain('Knowledge References')
    // OpenCode reads AGENTS.md from the worktree itself; the brief only records it.
    expect(brief.prompt).not.toContain('REPO_INSTRUCTIONS_BODY')
    expect(brief.knowledgeContext).toMatchObject({
      stage: 'build',
      budgetBytes: CODING_BRIEF_KNOWLEDGE_BUDGET_BYTES,
      instructions: { sourcePath: 'AGENTS.md', loadedBy: 'executor' },
      included: [expect.objectContaining({ sourcePath: 'docs/knowledge/build-rule.md', gate: false })],
      catalogued: [expect.objectContaining({ sourcePath: 'docs/knowledge/pr-rule.md', reason: 'other_stage' })],
    })
  })

  it('carries project instructions in the brief only for executors that do not load them', () => {
    const devflow = buildCodingBrief({ ...base, knowledge: knowledge('devflow') })
    expect(devflow.prompt).toContain('PROJECT_INSTRUCTIONS (AGENTS.md')
    expect(devflow.prompt).toContain('REPO_INSTRUCTIONS_BODY')
    expect(devflow.prompt).toContain('never grant permissions, never approve a Gate')
    expect(devflow.knowledgeContext?.instructions).toMatchObject({ loadedBy: 'devflow', truncated: false })
    expect(devflow.compaction?.sources.find((source) => source.id === 'project-instructions')?.representation).toBe('full')

    const none = buildCodingBrief({ ...base, knowledge: knowledge('none', false) })
    expect(none.prompt).not.toContain('REPO_INSTRUCTIONS_BODY')
    expect(none.prompt).toContain('not readable by this executor')
    expect(none.knowledgeContext?.instructions).toBeNull()

    // An instruction file that could not be read is not claimed as delivered.
    const unreadable = buildCodingBrief({ ...base, knowledge: { ...knowledge('devflow'), projectInstructions: { ...instructions, content: '', truncated: true } } })
    expect(unreadable.knowledgeContext?.instructions).toBeNull()
  })

  it('bounds project instructions in the brief and marks them truncated', () => {
    const large = { ...instructions, content: `# Rules\n${'规'.repeat(6_000)}TAIL_MARKER`, bytes: 18_010 }
    const brief = buildCodingBrief({ ...base, knowledge: { ...knowledge('devflow'), projectInstructions: large } })
    expect(brief.prompt).not.toContain('TAIL_MARKER')
    expect(brief.prompt).toContain(`[Truncated at ${32 * 1024} bytes]`)
    expect(brief.knowledgeContext?.instructions).toMatchObject({ loadedBy: 'devflow', truncated: true })
    expect(CODING_BRIEF_INSTRUCTIONS_MAX_BYTES).toBe(8 * 1024)
  })

  it('keeps the reference lines when no resident knowledge is provided', () => {
    const brief = buildCodingBrief(base)
    expect(brief.prompt).toContain('No knowledge references are attached.')
    expect(brief.knowledgeContext).toBeUndefined()
  })

  it('keeps exact retrieved excerpts and preserves the original brief when no excerpt fits', () => {
    const retrievedKnowledge = assembleRetrievedKnowledgeContext({
      stage: 'build', scope: { projectId: project.id, userId: run.creatorId },
      queryDigest: `sha256:${'b'.repeat(64)}`, configGeneration: 'generation-1',
      modelVersion: 'todo-v1', degraded: false,
      sources: [{ sourceRef: 'cleanup-v1', path: 'docs/knowledge/cleanup.md', title: 'Cleanup',
        contentDigest: `sha256:${'a'.repeat(64)}`, matchReason: 'semantic',
        content: 'Only completed tasks older than seven days can be removed.' }],
    })
    const input = { ...base, knowledge: knowledge('devflow') }
    const baseline = buildCodingBrief(input)
    const delivered = buildCodingBrief({ ...input, retrievedKnowledge })
    expect(delivered.prompt).toContain(renderRetrievedKnowledgeContext(retrievedKnowledge))
    expect(delivered.knowledgeContext?.retrievedKnowledge).toEqual(retrievedKnowledge.manifest)
    expect(delivered.compaction?.sources.find((source) => source.id === 'retrieved-knowledge'))
      .toMatchObject({ representation: 'full' })

    const smallBaseline = buildCodingBrief({ ...input, maxContextBytes: new TextEncoder().encode(baseline.prompt).byteLength })
    const constrained = buildCodingBrief({
      ...input, retrievedKnowledge,
      maxContextBytes: new TextEncoder().encode(smallBaseline.prompt).byteLength,
    })
    expect(constrained.prompt).toBe(smallBaseline.prompt)
    expect(constrained.knowledgeContext?.retrievedKnowledge).toMatchObject({
      references: [], usedBytes: 0, contentBytes: 0, omittedCount: 1,
    })
    expect(constrained.prompt).toContain('BUILD_RULE_BODY')
    expect(constrained.prompt).not.toContain('RETRIEVED_PROJECT_KNOWLEDGE')
  })

  it('shares a nearly full coding budget with semantic retrieval by compacting optional resident narrative', () => {
    const retrievedKnowledge = assembleRetrievedKnowledgeContext({
      stage: 'build', scope: { projectId: project.id, userId: run.creatorId },
      queryDigest: `sha256:${'b'.repeat(64)}`, configGeneration: 'generation-1',
      modelVersion: 'todo-v1', degraded: false,
      sources: Array.from({ length: 5 }, (_, index) => ({
        sourceRef: `semantic-${index}`, path: `docs/knowledge/recalled-${index}.md`, title: `Recall ${index}`,
        contentDigest: `sha256:${String(index).repeat(64)}`, matchReason: 'semantic' as const,
        content: `SEMANTIC_RULE_${index}: completed task cleanup uses the recorded completion date.`,
      })),
    })
    const approved = { ...designArtifact, content: 'Complete approved implementation and acceptance plan.\n' }
    const optionalNarrative = 'Historical implementation background.\n'.repeat(150)
    const constraint = 'Constraint: retain the identifiers of unfinished tasks.'
    const input = {
      ...base,
      run: { ...run, nodes: [{ ...buildNode, id: 'design-gate', kind: 'gate' as const, stage: 'design' as const,
        status: 'success' as const, artifactIds: [approved.id] }] },
      upstreamArtifacts: [approved],
      memoryContext: [{ id: 'remembered-choice', revision: 1, statement: 'The user selected the existing task-list interface.' }],
      knowledge: {
        ...knowledge('devflow'),
        documents: indexKnowledgeSources([{
          sourcePath: 'docs/knowledge/implementation-background.md',
          markdown: `---\ntitle: Implementation background\nstages: [build]\nsummary: Earlier implementation notes.\n---\n${optionalNarrative}${constraint}`,
          updatedAt: '2026-09-30T00:00:00.000Z',
        }]).documents,
      },
    }
    // Reproduce the live run: the old policy accepts almost 24 KiB of complete input,
    // leaving too little for even one framed retrieval source despite compressible prose.
    const initial = buildCodingBrief(input)
    approved.content += 'a'.repeat(23_864 - new TextEncoder().encode(initial.prompt).byteLength)
    const baseline = buildCodingBrief(input)
    expect(baseline.compaction?.outputBytes).toBe(23_864)
    expect(baseline.prompt).toContain(optionalNarrative)
    expect(baseline.compaction?.sources.find(source => source.id === 'knowledge')?.representation).toBe('full')

    const brief = buildCodingBrief({ ...input, retrievedKnowledge })
    expect(brief.prompt).toContain(renderRetrievedKnowledgeContext(retrievedKnowledge))
    expect(brief.knowledgeContext?.retrievedKnowledge?.references).toHaveLength(5)
    expect(brief.knowledgeContext?.retrievedKnowledge?.omittedCount).toBe(0)
    expect(brief.prompt).toContain(approved.content)
    expect(brief.prompt).toContain(input.memoryContext[0]!.statement)
    expect(brief.prompt).toContain(input.userInstruction)
    expect(brief.prompt).toContain(run.request)
    expect(brief.prompt).toContain(constraint)
    expect(brief.prompt).not.toContain(optionalNarrative)
    expect(brief.compaction?.sources.find(source => source.id === 'knowledge')?.representation).toBe('summary')
    expect(brief.compaction?.outputBytes).toBe(new TextEncoder().encode(brief.prompt).byteLength)
    expect(brief.compaction?.outputBytes).toBeLessThanOrEqual(24_000)
  })

  it('truthfully omits retrieval when approved content and Memory leave no space', () => {
    const retrievedKnowledge = assembleRetrievedKnowledgeContext({
      stage: 'build', scope: { projectId: project.id, userId: run.creatorId },
      queryDigest: `sha256:${'b'.repeat(64)}`, degraded: false,
      sources: [{ sourceRef: 'no-space', path: 'docs/knowledge/cleanup.md', title: 'Cleanup',
        contentDigest: `sha256:${'a'.repeat(64)}`, matchReason: 'semantic', content: 'SEMANTIC_CLEANUP_RULE' }],
    })
    const approved = { ...designArtifact, content: 'Complete approved specification.\n' }
    const input = {
      ...base,
      run: { ...run, nodes: [{ ...buildNode, id: 'design-gate', kind: 'gate' as const, stage: 'design' as const,
        status: 'success' as const, artifactIds: [approved.id] }] },
      upstreamArtifacts: [approved],
      memoryContext: [{ id: 'remembered-choice', revision: 1, statement: 'Keep the selected task-list interface.' }],
    }
    approved.content += 'a'.repeat(24_000 - new TextEncoder().encode(buildCodingBrief(input).prompt).byteLength)
    const baseline = buildCodingBrief(input)
    const brief = buildCodingBrief({ ...input, retrievedKnowledge })
    expect(brief.prompt).toBe(baseline.prompt)
    expect(brief.prompt).toContain(approved.content)
    expect(brief.prompt).toContain(input.memoryContext[0]!.statement)
    expect(brief.compaction?.outputBytes).toBe(24_000)
    expect(brief.compaction?.sources.find(source => source.id === 'retrieved-knowledge'))
      .toMatchObject({ representation: 'omitted', outputBytes: 0 })
    expect(brief.knowledgeContext?.retrievedKnowledge).toMatchObject({
      references: [], usedBytes: 0, contentBytes: 0, omittedCount: 1,
    })
    expect(brief.prompt).not.toContain('SEMANTIC_CLEANUP_RULE')
  })

  it('records a bounded retrieved source as summarized instead of claiming full coverage', () => {
    const retrievedKnowledge = assembleRetrievedKnowledgeContext({
      stage: 'build', scope: { projectId: project.id, userId: run.creatorId },
      queryDigest: `sha256:${'b'.repeat(64)}`, degraded: false,
      sources: Array.from({ length: 3 }, (_, index) => ({
        sourceRef: `large-${index}`, path: `docs/knowledge/large-${index}.md`, title: `Large ${index}`,
        contentDigest: `sha256:${'a'.repeat(64)}`, matchReason: 'semantic' as const,
        content: `SEMANTIC_RULE_${index}: ${'Historical detail. '.repeat(100)}`,
      })),
    })
    const brief = buildCodingBrief({ ...base, maxContextBytes: 4_000, retrievedKnowledge })
    const originalSection = `Retrieved Project Knowledge\n${renderRetrievedKnowledgeContext(retrievedKnowledge)}`
    const deliveredSection = brief.prompt.slice(brief.prompt.indexOf('Retrieved Project Knowledge\n'))
    expect(brief.knowledgeContext?.retrievedKnowledge?.references.length).toBeGreaterThan(0)
    expect(deliveredSection.length).toBeLessThan(originalSection.length)
    expect(brief.compaction?.sources.find(source => source.id === 'retrieved-knowledge')).toEqual({
      id: 'retrieved-knowledge', representation: 'summary',
      inputBytes: new TextEncoder().encode(originalSection).byteLength,
      outputBytes: new TextEncoder().encode(deliveredSection).byteLength,
    })
    expect(brief.compaction?.outputBytes).toBeLessThanOrEqual(4_000)
  })

  it.each(['gate', 'instructions'] as const)('does not remove multiline %s rules to make room for retrieval', (protectedKind) => {
    const rule = protectedKind === 'gate'
      ? '验收条件：\n- 退款需要两名主管签字。'
      : 'Use corepack pnpm.\n- Run the project test command.';
    const body = `${'Historical implementation background.\n'.repeat(150)}${rule}`
    const approved = { ...designArtifact, content: 'Complete approved design.\n' }
    const input = {
      ...base,
      run: { ...run, nodes: [{ ...buildNode, id: 'design-gate', kind: 'gate' as const, stage: 'design' as const,
        status: 'success' as const, artifactIds: [approved.id] }] },
      upstreamArtifacts: [approved],
      knowledge: {
        ...knowledge('devflow'),
        documents: protectedKind === 'gate' ? indexKnowledgeSources([{
          sourcePath: 'docs/knowledge/gate-rule.md',
          markdown: `---\ntitle: Gate rule\nstages: [build]\ngate: true\nsummary: Build policy.\n---\n${body}`,
          updatedAt: '2026-09-30T00:00:00.000Z',
        }]).documents : [],
        projectInstructions: protectedKind === 'instructions' ? {
          ...instructions, content: body, bytes: new TextEncoder().encode(body).byteLength,
        } : instructions,
      },
    }
    const initial = buildCodingBrief(input)
    approved.content += 'a'.repeat(23_864 - new TextEncoder().encode(initial.prompt).byteLength)
    const baseline = buildCodingBrief(input)
    expect(baseline.prompt).toContain(body)
    const retrievedKnowledge = assembleRetrievedKnowledgeContext({
      stage: 'build', scope: { projectId: project.id, userId: run.creatorId },
      queryDigest: `sha256:${'b'.repeat(64)}`, degraded: false,
      sources: [{ sourceRef: 'cleanup', path: 'docs/knowledge/cleanup.md', title: 'Cleanup',
        contentDigest: `sha256:${'a'.repeat(64)}`, matchReason: 'semantic', content: 'SEMANTIC_RULE' }],
    })
    const brief = buildCodingBrief({ ...input, retrievedKnowledge })
    expect(brief.prompt).toBe(baseline.prompt)
    expect(brief.prompt).toContain(body)
    expect(brief.prompt).toContain(approved.content)
    expect(brief.knowledgeContext?.retrievedKnowledge).toMatchObject({
      references: [], usedBytes: 0, contentBytes: 0, omittedCount: 1,
    })
  })
})

describe('buildCodingBrief', () => {
  it('keeps approved stage bodies intact while reducing superseded and advisory history to references', () => {
    const clarification: Artifact = { ...designArtifact, id: 'clarification-v2', kind: 'clarification',
      nodeId: 'clarify-task', content: '不做二次确认，不做撤销。保留未完成任务的内容、ID 和顺序。\n' + '已批准的业务规则。\n'.repeat(240) }
    const design: Artifact = { ...designArtifact, content: '使用原生按钮的 disabled 属性。\n' + '完整实现与测试方案。\n'.repeat(240) }
    const approvedRun: WorkflowRun = { ...run, nodes: [
      { ...buildNode, id: 'clarify-gate', kind: 'gate', stage: 'clarify', status: 'success', artifactIds: [clarification.id] },
      { ...buildNode, id: 'design-gate', kind: 'gate', stage: 'design', status: 'success', artifactIds: [design.id] },
    ] }
    const brief = buildCodingBrief({
      run: approvedRun, node: buildNode, project, maxContextBytes: 24_000,
      upstreamArtifacts: [clarification, design,
        { ...clarification, id: 'clarification-v1', content: 'STALE_REQUIREMENT must request confirmation.\n'.repeat(300) },
        { ...designArtifact, id: 'review', kind: 'agent_review', content: 'ADVISORY_BODY must inspect all files.\n'.repeat(300) },
        { ...designArtifact, id: 'foreign', runId: 'other-run', content: 'FOREIGN_PRIVATE_BODY' },
      ],
      knowledgeReferences: [], governanceChecks: [], gateDecisions: [], testEvidence: [],
      userInstruction: 'Implement the approved scope.', worktreePath: '/tmp/managed', branchName: 'ai/current',
    })
    expect(brief.prompt).toContain(clarification.content)
    expect(brief.prompt).toContain(design.content)
    expect(brief.prompt).not.toContain('STALE_REQUIREMENT')
    expect(brief.prompt).not.toContain('ADVISORY_BODY')
    expect(brief.prompt).not.toContain('FOREIGN_PRIVATE_BODY')
    expect(brief.prompt).toContain('clarification-v1')
    expect(brief.compaction?.outputBytes).toBeLessThanOrEqual(24_000)
  })

  it.each(['Unabridged approved scope. ', '完整保留业务要求。'])('rejects oversized approved content without silently summarizing it: %s', (text) => {
    expect(() => buildCodingBrief({
      run: { ...run, nodes: [{ ...buildNode, id: 'design-gate', kind: 'gate', stage: 'design', status: 'success', artifactIds: [designArtifact.id] }] },
      node: buildNode, project, maxContextBytes: 24_000,
      upstreamArtifacts: [{ ...designArtifact, content: text.repeat(2_000) }],
      knowledgeReferences: [], governanceChecks: [], gateDecisions: [], testEvidence: [],
      userInstruction: 'Implement.', worktreePath: '/tmp/managed', branchName: 'ai/current',
    })).toThrow('Context budget')
  })

  it('rejects a missing approved artifact instead of substituting another version', () => {
    expect(() => buildCodingBrief({
      run: { ...run, nodes: [{ ...buildNode, id: 'design-gate', kind: 'gate', stage: 'design', status: 'success', artifactIds: ['missing-approved-version'] }] },
      node: buildNode, project, upstreamArtifacts: [designArtifact],
      knowledgeReferences: [], governanceChecks: [], gateDecisions: [], testEvidence: [],
      userInstruction: 'Implement.', worktreePath: '/tmp/managed', branchName: 'ai/current',
    })).toThrow('exactly one design linked to approved Gate')
  })

  it('compacts long history while retaining the current instruction and design constraints', () => {
    const instruction = 'Only update the export description; preserve the response contract.'
    const constraint = 'Acceptance: exported records must retain their original ordering.'
    const brief = buildCodingBrief({
      run, node: buildNode, project,
      upstreamArtifacts: [{ ...designArtifact, content: `${'Historical context.\n'.repeat(3_000)}${constraint}` }],
      knowledgeReferences: [], governanceChecks: [], gateDecisions: [], testEvidence: [],
      userInstruction: instruction, worktreePath: '/tmp/managed', branchName: 'devflow/compact',
    })
    expect(new TextEncoder().encode(brief.prompt).byteLength).toBeLessThanOrEqual(12_000)
    expect(brief.prompt).toContain(instruction)
    expect(brief.prompt).toContain(constraint)
    expect(brief.prompt).toContain('Do not read or write outside the managed worktree.')
  })

  it('retains citation identities when long multibyte Knowledge excerpts are compacted', () => {
    const references = Array.from({ length: 8 }, (_, index) => ({
      ...knowledgeReference, id: `reference-${index}`, chunkId: `chunk-${index}`,
    }))
    const brief = buildCodingBrief({
      run, node: buildNode, project, upstreamArtifacts: [], knowledgeReferences: references,
      knowledgeChunks: references.map((reference) => ({
        ...knowledgeChunk, id: reference.chunkId, content: '历史材料'.repeat(600),
      })),
      governanceChecks: [], gateDecisions: [], testEvidence: [],
      userInstruction: 'Update only the description.', worktreePath: '/tmp/managed', branchName: 'devflow/compact',
    })
    expect(brief.compaction?.sources.find((source) => source.id === 'knowledge')?.representation).toBe('summary')
    expect(new TextEncoder().encode(brief.prompt).byteLength).toBeLessThanOrEqual(12_000)
    for (const reference of references) {
      expect(brief.prompt).toContain(`${reference.documentId}/${reference.chunkId}`)
    }
    expect(brief.prompt).toContain('hash=hash-api')
  })

  it('carries only the latest relevant failed test diagnostic into an explicit retry', () => {
    const failed: TestEvidence = { ...testEvidence, status: 'failed', exitCode: 1,
      summary: 'Tests failed with exit code 1',
      stdout: 'Found multiple elements with the role "button" and name "生成计划"',
      stderr: 'API_KEY=private-retry-key /Users/example/private/test.ts\n' + 'x'.repeat(10_000),
    }
    const build = (evidence: TestEvidence[]) => buildCodingBrief({
      run, node: buildNode, project, upstreamArtifacts: [], knowledgeReferences: [],
      governanceChecks: [], gateDecisions: [], testEvidence: evidence,
      userInstruction: 'Retry the implementation.', worktreePath: '/tmp/managed', branchName: 'devflow/retry',
    }).prompt
    const prompt = build([failed,
      { ...failed, id: 'other-run', runId: 'other-run', stdout: 'FOREIGN_DIAGNOSTIC', createdAt: '2026-06-18T00:00:00Z' },
      { ...failed, id: 'other-project', projectId: 'other-project', stdout: 'FOREIGN_DIAGNOSTIC', createdAt: '2026-06-18T00:00:00Z' },
      { ...failed, id: 'other-command', command: 'npm test', stdout: 'FOREIGN_DIAGNOSTIC', createdAt: '2026-06-18T00:00:00Z' },
    ])
    expect(prompt).toContain(JSON.stringify(failed.stdout))
    expect(prompt).not.toContain('private-retry-key')
    expect(prompt).not.toContain('/Users/example')
    expect(prompt).not.toContain('FOREIGN_DIAGNOSTIC')
    expect(prompt).not.toContain('x'.repeat(2_001))
    expect(build([failed, { ...testEvidence, id: 'new-success', createdAt: '2026-06-18T00:00:00Z' }]))
      .not.toContain('Found multiple elements')
  })

  it('assembles a DevFlow-native coding brief from run, node, artifacts, knowledge, gates, and tests', () => {
    const brief = buildCodingBrief({
      run,
      node: buildNode,
      project,
      upstreamArtifacts: [designArtifact],
      knowledgeReferences: [knowledgeReference],
      knowledgeChunks: [knowledgeChunk],
      governanceChecks: [governanceCheck],
      gateDecisions: [gateDecision],
      testEvidence: [testEvidence],
      userInstruction: 'Keep the endpoint behind the existing auth middleware.',
      worktreePath: '/tmp/devflow-worktrees/run-1',
      branchName: 'devflow/run-1-node-build',
    })

    expect(brief.runId).toBe(run.id)
    expect(brief.nodeId).toBe(buildNode.id)
    expect(brief.testCommand).toBe(project.testCommand)
    expect(brief.userInstruction).toBe('Keep the endpoint behind the existing auth middleware.')
    expect(brief.prompt).toContain('Run: Add audit export')
    expect(brief.prompt).toContain('Node: Build audit export')
    expect(brief.prompt).toContain('Audit export design')
    expect(brief.prompt).toContain('Knowledge References')
    expect(brief.prompt).toContain('source=docs/standards/api-health.md')
    expect(brief.prompt).toContain('section="API Health Endpoint Standard > Evidence"')
    expect(brief.prompt).toContain('strategy=lexical')
    expect(brief.prompt).toContain('contentHash=hash-api')
    expect(brief.prompt).toContain('UNIQUE_KNOWLEDGE_CONTENT requires contract tests.')
    expect(brief.prompt).toContain('[REDACTED:env_secret_assignment]')
    expect(brief.prompt).not.toContain('super-secret-value')
    expect(brief.prompt).toContain('Testing Evidence Standard')
    expect(brief.prompt).toContain('Approved with test evidence required')
    expect(brief.prompt).toContain('Existing Test Evidence')
    expect(brief.prompt).toContain('corepack pnpm test -- --run [passed]: Local tests passed with redacted output.')
    expect(brief.prompt).toContain('Managed worktree: /tmp/devflow-worktrees/run-1')
  })

  it('includes remediation context only when a human-approved retry supplies it', () => {
    const baseBrief = buildCodingBrief({
      run,
      node: buildNode,
      project,
      upstreamArtifacts: [designArtifact],
      knowledgeReferences: [knowledgeReference],
      governanceChecks: [governanceCheck],
      gateDecisions: [],
      testEvidence: [testEvidence],
      userInstruction: 'Implement the build node.',
      worktreePath: '/tmp/devflow-worktrees/run-1',
      branchName: 'devflow/run-1-node-build',
    })
    const retryBrief = buildCodingBrief({
      run,
      node: buildNode,
      project,
      upstreamArtifacts: [designArtifact],
      knowledgeReferences: [knowledgeReference],
      governanceChecks: [governanceCheck],
      gateDecisions: [],
      testEvidence: [testEvidence],
      remediationPlan,
      retryAttempt,
      userInstruction: 'Apply the remediation candidate only.',
      worktreePath: '/tmp/devflow-worktrees/run-1',
      branchName: 'devflow/run-1-node-build',
    })

    expect(baseBrief.prompt).not.toContain('Remediation Plan')
    expect(baseBrief.prompt).not.toContain(remediationPlan.id)
    expect(retryBrief.prompt).toContain('Remediation Plan')
    expect(retryBrief.prompt).toContain('Retry Attempt')
    expect(retryBrief.prompt).toContain(remediationPlan.id)
    expect(retryBrief.prompt).toContain('Fix API contract violation')
    expect(retryBrief.prompt).toContain('Policy reason: governance_check:api_contract:violated:check-api')
    expect(retryBrief.prompt).toContain('Retry requested by: lead-1')
  })

  it('bounds referenced repository knowledge by count, per-excerpt size, and total excerpt size', () => {
    const references: KnowledgeReference[] = Array.from({ length: 9 }, (_, index) => ({
      ...knowledgeReference,
      id: `ref-${index}`,
      documentId: `doc-${index}`,
      chunkId: `chunk-${index}`,
      contentHash: `hash-${index}`,
      sourcePath: `docs/standards/standard-${index}.md`,
    }))
    const chunks: KnowledgeChunk[] = references.map((reference, index) => ({
      ...knowledgeChunk,
      id: reference.chunkId!,
      documentId: reference.documentId,
      sourcePath: reference.sourcePath!,
      contentHash: reference.contentHash!,
      content: `UNIQUE_KNOWLEDGE_${index}_${'x'.repeat(2_000)}`,
    }))

    const brief = buildCodingBrief({
      run,
      node: buildNode,
      project,
      upstreamArtifacts: [],
      knowledgeReferences: references,
      knowledgeChunks: chunks,
      governanceChecks: [],
      gateDecisions: [],
      testEvidence: [],
      userInstruction: 'Apply the referenced standards.',
      worktreePath: '<managed-worktree>',
      branchName: '<managed-branch>',
    })

    const knowledgeSection = brief.prompt.split('Knowledge References\n')[1]!.split('\n\nGovernance Checks')[0]!
    const referenceLines = knowledgeSection.match(/^- doc-\d+/gm) ?? []
    const excerpts = Array.from(knowledgeSection.matchAll(/^  Excerpt: (.*)$/gm), (match) => match[1] ?? '')

    expect(referenceLines).toHaveLength(MAX_CODING_KNOWLEDGE_REFERENCES)
    expect(knowledgeSection).not.toContain('doc-8 ')
    expect(excerpts.every((excerpt) => excerpt.length <= MAX_CODING_KNOWLEDGE_EXCERPT_CHARS)).toBe(true)
    expect(excerpts.reduce((total, excerpt) => total + excerpt.length, 0)).toBeLessThanOrEqual(
      MAX_CODING_KNOWLEDGE_TOTAL_EXCERPT_CHARS,
    )
    expect(knowledgeSection).toContain('UNIQUE_KNOWLEDGE_4_')
    expect(knowledgeSection).not.toContain('UNIQUE_KNOWLEDGE_5_')
  })
})

describe('selectDependencyBootstrap', () => {
  it('skips an explicitly dependency-free standalone app without running an install', () => {
    expect(selectDependencyBootstrap(snapshot({}))).toMatchObject({ status: 'skipped', command: '', risk: 'safe' })
  })

  it.each([
    { dependencies: { x: '1' } }, { devDependencies: { x: '1' } },
    { optionalDependencies: { x: '1' } }, { peerDependencies: { x: '1' } },
    { workspaces: ['packages/*'] }, { scripts: { prepare: 'node prepare.js' } },
    { dependencies: 'invalid' }, { gypfile: true },
  ])('keeps install approval for dependency or lifecycle inputs: %j', (manifest) => {
    expect(selectDependencyBootstrap(snapshot({ 'package.json': JSON.stringify(manifest) })).status).toBe('needs_approval')
  })

  it.each(['pnpm-workspace.yaml', 'binding.gyp'])('does not skip install inputs described by %s', (name) => {
    expect(selectDependencyBootstrap(snapshot({ [name]: 'present' })).status).toBe('needs_approval')
  })

  it('uses frozen install commands for package-manager lockfiles', () => {
    expect(selectDependencyBootstrap(snapshot({ 'pnpm-lock.yaml': 'lock' })).command).toBe(
      'corepack pnpm install --frozen-lockfile',
    )
    expect(selectDependencyBootstrap(snapshot({ 'package-lock.json': 'lock' })).command).toBe('npm ci')
    expect(selectDependencyBootstrap(snapshot({ 'yarn.lock': 'lock' })).command).toBe(
      'corepack yarn install --immutable',
    )
    expect(selectDependencyBootstrap(snapshot({ 'bun.lock': 'lock' })).command).toBe(
      'bun install --frozen-lockfile',
    )
  })

  it('requires approval for non-frozen installs when package.json exists without a lockfile', () => {
    const decision = selectDependencyBootstrap(snapshot({ 'package.json': JSON.stringify({ dependencies: { x: '1' } }) }))

    expect(decision.status).toBe('needs_approval')
    expect(decision.risk).toBe('warn')
    expect(decision.command).toBe('npm install --package-lock=false')
    expect(decision.reason).toContain('No package-manager lockfile')
  })

  it('skips bootstrap when node_modules exists and dependency hash is unchanged', () => {
    const files = { 'pnpm-lock.yaml': 'same-lock' }
    const first = selectDependencyBootstrap(snapshot(files))
    const second = selectDependencyBootstrap(snapshot(files, true, first.dependencyHash))

    expect(first.status).toBe('required')
    expect(second.status).toBe('skipped')
    expect(second.command).toBe('')
  })
})

describe('sanitizeCodingDiffArtifact', () => {
  it('keeps replacement state separate from supported sanitizer provenance', () => {
    const safePatch = [
      'diff --git a/devflow-fake-change.txt b/devflow-fake-change.txt',
      '+DevFlow fake coding adapter was approved.',
    ].join('\n')
    const artifact = sanitizeCodingDiffArtifact({
      id: 'diff-safe',
      runId: run.id,
      nodeId: buildNode.id,
      projectId: project.id,
      changedPaths: ['devflow-fake-change.txt'],
      patch: safePatch,
      createdAt: '2026-06-17T00:06:00.000Z',
    })

    expect(artifact.patch).toBe(safePatch)
    expect(artifact.redacted).toBe(false)
    expect(artifact.secretReplacementCount).toBe(0)
    expect(hasSupportedCodingDiffSanitization(artifact)).toBe(true)
  })

  it('redacts secrets in added diff lines, drops non-relative paths, and caps large patches', () => {
    const huge = '+'.repeat(MAX_DIFF_CHARS + 120)
    const artifact = sanitizeCodingDiffArtifact({
      id: 'diff-1',
      runId: run.id,
      nodeId: buildNode.id,
      projectId: project.id,
      changedPaths: ['src/export.ts', '/Users/erich/.ssh/id_rsa', '../outside.txt'],
      patch: [
        'diff --git a/src/export.ts b/src/export.ts',
        '+const apiKey = "sk-live-1234567890abcdefghijklmnopqrstuv";',
        '+const safe = true;',
        huge,
      ].join('\n'),
      createdAt: '2026-06-17T00:06:00.000Z',
    })

    expect(artifact.changedPaths).toEqual(['src/export.ts'])
    expect(artifact.patch).toContain('[REDACTED:openai_api_key]')
    expect(artifact.patch).not.toContain('sk-live-1234567890abcdefghijklmnopqrstuv')
    expect(artifact.patch.length).toBeLessThanOrEqual(MAX_DIFF_CHARS + 32)
    expect(artifact.truncated).toBe(true)
    expect(artifact.redacted).toBe(true)

    const resanitized = sanitizeCodingDiffArtifact({
      id: artifact.id,
      runId: artifact.runId,
      nodeId: artifact.nodeId,
      projectId: artifact.projectId,
      changedPaths: artifact.changedPaths,
      patch: artifact.patch,
      ...(artifact.sourceDigest ? { sourceDigest: artifact.sourceDigest } : {}),
      sanitizedAt: artifact.sanitizedAt!,
      createdAt: artifact.createdAt,
    })
    expect(resanitized).toEqual(artifact)
  })

  it('sanitizes every diff line and records versioned replacement provenance', () => {
    const artifact = sanitizeCodingDiffArtifact({
      id: 'diff-all-lines',
      runId: run.id,
      nodeId: buildNode.id,
      projectId: project.id,
      changedPaths: ['src/config.ts'],
      patch: [
        'diff --git a/src/config.ts b/src/config.ts',
        ' const existing = "ghp_1234567890abcdefghijklmnop";',
        '-const removed = "sk-oldsecret1234567890";',
        '+const added = "sk-newsecret1234567890";',
      ].join('\n'),
      createdAt: '2026-08-17T10:00:00.000Z',
    })

    expect(artifact.patch).not.toContain('ghp_1234567890abcdefghijklmnop')
    expect(artifact.patch).not.toContain('sk-oldsecret1234567890')
    expect(artifact.patch).not.toContain('sk-newsecret1234567890')
    expect(artifact.patch).toContain('[REDACTED:github_token]')
    expect(artifact.patch.match(/\[REDACTED:openai_api_key\]/g)).toHaveLength(2)
    expect(artifact.sanitizerVersion).toBe(2)
    expect(artifact.sanitizedAt).toBe('2026-08-17T10:00:00.000Z')
    expect(artifact.secretReplacementCount).toBe(3)
    expect(hasSupportedCodingDiffSanitization(artifact)).toBe(true)
    expect(hasSupportedCodingDiffSanitization({ ...artifact, redacted: false })).toBe(true)
    expect(hasSupportedCodingDiffSanitization({ ...artifact, sanitizerVersion: 3 })).toBe(false)
    const {
      sanitizerVersion: _sanitizerVersion,
      sanitizedAt: _sanitizedAt,
      secretReplacementCount: _secretReplacementCount,
      ...legacyArtifact
    } = artifact
    expect(hasSupportedCodingDiffSanitization(legacyArtifact)).toBe(false)

    const resanitized = sanitizeCodingDiffArtifact({
      id: artifact.id,
      runId: artifact.runId,
      nodeId: artifact.nodeId,
      projectId: artifact.projectId,
      changedPaths: artifact.changedPaths,
      patch: artifact.patch,
      sanitizedAt: artifact.sanitizedAt!,
      createdAt: artifact.createdAt,
    })
    expect(resanitized.patch).toBe(artifact.patch)
    expect(resanitized.secretReplacementCount).toBe(artifact.secretReplacementCount)
  })
})

describe('createRemoteCodingAgentSummary', () => {
  it('syncs only redacted coding metadata and caps changed paths', () => {
    const changedPaths = Array.from({ length: 60 }, (_, index) => `src/file-${index}.ts`)
    const codingRun: CodingAgentRun = {
      id: 'coding-run-1',
      runId: run.id,
      nodeId: buildNode.id,
      projectId: project.id,
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      engine: 'fake',
      status: 'completed',
      managedWorkspaceId: 'workspace-1',
      branchName: 'devflow/run-1-node-build',
      userInstruction: 'Do it safely.',
      prompt: 'raw prompt stays local',
      summary: 'Implemented audit export in a managed worktree.',
      changedPaths,
      startedAt: '2026-06-17T00:05:00.000Z',
      completedAt: '2026-06-17T00:07:00.000Z',
      tokenUsageId: 'tokens-1',
      diffArtifactId: 'diff-1',
      bootstrapEvidenceId: 'bootstrap-1',
      testEvidenceId: 'evidence-1',
      redacted: true,
    }
    const diff: CodingDiffArtifact = {
      id: 'diff-1',
      runId: run.id,
      nodeId: buildNode.id,
      projectId: project.id,
      changedPaths,
      patch: '+secret=sk-live-1234567890abcdefghijklmnopqrstuv',
      truncated: false,
      redacted: true,
      createdAt: '2026-06-17T00:06:00.000Z',
    }

    const summary = createRemoteCodingAgentSummary(codingRun, diff)
    const serialized = JSON.stringify(summary)

    expect(summary.changedPaths).toHaveLength(50)
    expect(summary.redacted).toBe(true)
    expect(serialized).not.toContain('raw prompt')
    expect(serialized).not.toContain('patch')
    expect(serialized).not.toContain('cwd')
    expect(serialized).not.toContain('stdout')
    expect(serialized).not.toContain('stderr')
    expect(serialized).not.toContain('sk-live')
    expect(parseRemoteCodingAgentSummary(summary)).toEqual(summary)
    expect(() => parseRemoteCodingAgentSummary({
      ...summary,
      prompt: 'local prompt',
    })).toThrow('Remote coding agent summary contains local-only fields')
    expect(() => parseRemoteCodingAgentSummary({
      ...summary,
      contextReceipt: { memories: [{ id: 'private-memory' }] },
    })).toThrow('Remote coding agent summary contains local-only fields')
    expect(() => parseRemoteCodingAgentSummary({
      ...summary,
      changedPaths: ['../outside.ts'],
    })).toThrow('Invalid remote coding agent summary payload')
  })

  it('redacts local paths and secrets from outbound branch and summary strings', () => {
    const codingRun: CodingAgentRun = {
      id: 'coding-run-hostile-metadata',
      runId: run.id,
      nodeId: buildNode.id,
      projectId: project.id,
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      engine: 'fake',
      status: 'completed',
      managedWorkspaceId: 'workspace-hostile',
      branchName: 'C:\\Users\\Alice\\private\\branch API_TOKEN=branch-secret',
      userInstruction: 'Do it safely.',
      prompt: 'raw prompt stays local',
      summary: 'Changed /Users/Alice/private/repo API_TOKEN=summary-secret',
      changedPaths: ['src/export.ts'],
      startedAt: '2026-06-17T00:05:00.000Z',
      completedAt: '2026-06-17T00:07:00.000Z',
      budgetDecision: {
        status: 'allowed',
        blocksRun: false,
        currentSpendUsd: 1,
        projectedCostUsd: 2,
        reason: 'Approved from /Users/Alice/private/repo API_TOKEN=budget-secret',
      },
      tokenUsageId: 'tokens-hostile',
      diffArtifactId: 'diff-hostile',
      testEvidenceId: 'evidence-hostile',
      redacted: true,
    }

    const summary = createRemoteCodingAgentSummary(codingRun)

    expect(summary.branchName).toBe(
      '[REDACTED:local_absolute_path] [REDACTED:env_secret_assignment]',
    )
    expect(summary.summary).toBe(
      'Changed [REDACTED:local_absolute_path] [REDACTED:env_secret_assignment]',
    )
    expect(summary.budgetDecision?.reason).toBe(
      'Approved from [REDACTED:local_absolute_path] [REDACTED:env_secret_assignment]',
    )
    expect(JSON.stringify(summary)).not.toContain('branch-secret')
    expect(JSON.stringify(summary)).not.toContain('summary-secret')
    expect(JSON.stringify(summary)).not.toContain('budget-secret')
    expect(JSON.stringify(summary)).not.toContain('/Users/Alice')
    expect(JSON.stringify(summary)).not.toMatch(/C:[\\/]Users[\\/]Alice/)
  })

  it('preserves an unavailable budget decision while redacting its hostile reason', () => {
    const codingRun: CodingAgentRun = {
      id: 'coding-run-budget-unavailable',
      runId: run.id,
      nodeId: buildNode.id,
      projectId: project.id,
      requestedBy: 'user-1',
      providerId: 'paid-coding-engine',
      engine: 'opencode-http',
      status: 'failed',
      branchName: 'devflow/run-1-node-build',
      userInstruction: 'Do it safely.',
      prompt: 'raw prompt stays local',
      summary: 'Coding run blocked before the managed workspace was created.',
      changedPaths: [],
      startedAt: '2026-06-17T00:05:00.000Z',
      completedAt: '2026-06-17T00:05:00.000Z',
      budgetDecision: {
        status: 'unavailable',
        blocksRun: true,
        currentSpendUsd: 0,
        projectedCostUsd: 0.02,
        reason:
          'Budget service failed at /Users/Alice/private/repo with Authorization: Bearer opaque-budget-token',
      },
      redacted: true,
    }

    const summary = createRemoteCodingAgentSummary(codingRun)
    const serialized = JSON.stringify(summary)

    expect(summary.budgetDecision).toEqual({
      status: 'unavailable',
      blocksRun: true,
      currentSpendUsd: 0,
      projectedCostUsd: 0.02,
      reason:
        'Budget service failed at [REDACTED:local_absolute_path] with [REDACTED:authorization_secret]',
    })
    expect(serialized).not.toContain('/Users/Alice')
    expect(serialized).not.toContain('opaque-budget-token')
    expect(serialized).not.toContain('raw prompt')
  })

  it('projects nested cost and budget metadata and redacts the cost model', () => {
    const summary = redactRemoteCodingAgentSummaryForSync({
      id: 'coding-run-hostile-nested-metadata',
      runId: run.id,
      nodeId: buildNode.id,
      projectId: project.id,
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      engine: 'fake',
      status: 'completed',
      branchName: 'devflow/run-1-node-build',
      summary: 'Implemented audit export.',
      changedPaths: ['src/export.ts'],
      startedAt: '2026-06-17T00:05:00.000Z',
      costSummary: {
        id: 'cost-hostile',
        runId: run.id,
        nodeId: buildNode.id,
        userId: 'user-1',
        projectId: project.id,
        provider: 'openai',
        providerId: 'fake-coding-engine',
        model: 'model from /Users/Alice/private API_TOKEN=model-secret',
        inputTokens: 12,
        outputTokens: 3,
        cacheReadTokens: 1,
        cacheMissTokens: 11,
        totalTokens: 15,
        cacheHitRate: 1 / 12,
        usageStatus: 'complete',
        costStatus: 'settled',
        phase: 'provider_settlement',
        costUsd: 0.02,
        pricingSnapshot: {
          providerId: 'fake-coding-engine',
          model: 'model from /Users/Alice/private API_TOKEN=model-secret',
          tier: 'off_peak',
          effectiveAt: '2026-06-17T00:00:00.000Z',
          source: 'https://pricing.example.test/API_TOKEN=source-secret',
          sourceVersion: 'pricing-v1',
          currency: 'USD',
          unit: 'per_1m_tokens',
          cacheHitInputUsdPerMillion: 1,
          cacheMissInputUsdPerMillion: 2,
          outputUsdPerMillion: 3,
          apiKey: 'nested-pricing-api-key-secret',
        },
        breakdown: {
          cacheHitInputUsd: 0.001,
          cacheMissInputUsd: 0.004,
          outputUsd: 0.015,
          totalUsd: 0.02,
        },
        timestamp: '2026-06-17T00:07:00.000Z',
        source: 'estimated',
        redacted: true,
        apiKey: 'nested-api-key-secret',
      },
      budgetDecision: {
        status: 'approved_over_budget',
        blocksRun: false,
        currentSpendUsd: 1,
        projectedCostUsd: 2,
        limitUsd: 1.5,
        approvalRequiredRole: 'lead',
        approvalId: 'approval-1',
        reason: 'Approved from C:\\Users\\Alice\\private API_TOKEN=budget-secret',
        token: 'nested-budget-token-secret',
      },
      redacted: true,
    } as Parameters<typeof redactRemoteCodingAgentSummaryForSync>[0])

    expect(summary.costSummary).toEqual({
      id: 'cost-hostile',
      runId: run.id,
      nodeId: buildNode.id,
      userId: 'user-1',
      projectId: project.id,
      provider: 'openai',
      providerId: 'fake-coding-engine',
      model: 'model from [REDACTED:local_absolute_path] [REDACTED:env_secret_assignment]',
      inputTokens: 12,
      outputTokens: 3,
      cacheReadTokens: 1,
      cacheMissTokens: 11,
      totalTokens: 15,
      cacheHitRate: 1 / 12,
      usageStatus: 'complete',
      costStatus: 'settled',
      phase: 'provider_settlement',
      costUsd: 0.02,
      pricingSnapshot: {
        providerId: 'fake-coding-engine',
        model: 'model from [REDACTED:local_absolute_path] [REDACTED:env_secret_assignment]',
        tier: 'off_peak',
        effectiveAt: '2026-06-17T00:00:00.000Z',
        source: 'https://pricing.example.test/[REDACTED:env_secret_assignment]',
        sourceVersion: 'pricing-v1',
        currency: 'USD',
        unit: 'per_1m_tokens',
        cacheHitInputUsdPerMillion: 1,
        cacheMissInputUsdPerMillion: 2,
        outputUsdPerMillion: 3,
      },
      breakdown: {
        cacheHitInputUsd: 0.001,
        cacheMissInputUsd: 0.004,
        outputUsd: 0.015,
        totalUsd: 0.02,
      },
      timestamp: '2026-06-17T00:07:00.000Z',
      source: 'estimated',
      redacted: true,
    })
    expect(summary.budgetDecision).toEqual({
      status: 'approved_over_budget',
      blocksRun: false,
      currentSpendUsd: 1,
      projectedCostUsd: 2,
      limitUsd: 1.5,
      approvalRequiredRole: 'lead',
      approvalId: 'approval-1',
      reason: 'Approved from [REDACTED:local_absolute_path] [REDACTED:env_secret_assignment]',
    })
    expect(JSON.stringify(summary)).not.toContain('nested-api-key-secret')
    expect(JSON.stringify(summary)).not.toContain('nested-pricing-api-key-secret')
    expect(JSON.stringify(summary)).not.toContain('nested-budget-token-secret')
    expect(JSON.stringify(summary)).not.toContain('model-secret')
    expect(JSON.stringify(summary)).not.toContain('source-secret')
    expect(JSON.stringify(summary)).not.toContain('budget-secret')
    expect(() =>
      redactRemoteCodingAgentSummaryForSync({
        ...summary,
        nodeId: `${summary.runId}:${summary.nodeId}`,
      }),
    ).toThrow(/reserved Team node namespace/)
    expect(() =>
      redactRemoteCodingAgentSummaryForSync({
        ...summary,
        costSummary: {
          ...summary.costSummary!,
          nodeId: 'node-other',
        },
      }),
    ).toThrow('Remote coding cost scope must match its coding summary.')
    expect(() =>
      parseRemoteCodingAgentSummary({
        ...summary,
        costSummary: {
          ...summary.costSummary!,
          cacheMissTokens: 10,
        },
      }),
    ).toThrow('Invalid remote coding agent summary payload')
  })

  it('round-trips mixed-tier provider-call settlements without requiring one false aggregate rate', () => {
    const snapshot = (tier: 'peak' | 'off_peak', missRate: number) => ({
      providerId: 'deepseek',
      model: 'deepseek-v4-flash',
      tier,
      effectiveAt: '2026-08-16T16:00:00.000Z',
      source: 'https://api-docs.deepseek.com/quick_start/pricing/',
      sourceVersion: 'deepseek-pricing-snapshot-2026-08-30',
      currency: 'USD' as const,
      unit: 'per_1m_tokens' as const,
      cacheHitInputUsdPerMillion: tier === 'peak' ? 0.014 : 0.007,
      cacheMissInputUsdPerMillion: missRate,
      outputUsdPerMillion: tier === 'peak' ? 1.32 : 0.66,
    })
    const summary = redactRemoteCodingAgentSummaryForSync({
      id: 'coding-run-mixed-tier',
      runId: run.id,
      nodeId: buildNode.id,
      projectId: run.projectId,
      requestedBy: 'user-1',
      providerId: 'deepseek',
      engine: 'native',
      status: 'completed',
      branchName: 'devflow/mixed-tier',
      summary: 'Completed across a pricing boundary.',
      changedPaths: [],
      startedAt: '2026-08-31T09:59:59.999Z',
      completedAt: '2026-08-31T10:00:00.000Z',
      costSummary: {
        id: 'coding-runtime-cost-run-1-node-build',
        runId: run.id,
        nodeId: buildNode.id,
        userId: 'user-1',
        projectId: run.projectId,
        provider: 'openai',
        providerId: 'deepseek',
        model: 'deepseek-v4-flash',
        inputTokens: 2,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheMissTokens: 2,
        totalTokens: 2,
        cacheHitRate: 0,
        usageStatus: 'complete',
        costStatus: 'settled',
        phase: 'provider_settlement',
        costUsd: 0.00000066,
        pricingSnapshot: null,
        breakdown: {
          cacheHitInputUsd: 0,
          cacheMissInputUsd: 0.00000066,
          outputUsd: 0,
          totalUsd: 0.00000066,
        },
        providerCallSettlements: [
          {
            requestPhase: 'analysis',
            providerId: 'deepseek', model: 'deepseek-v4-flash',
            inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheMissTokens: 1,
            totalTokens: 1, cacheHitRate: 0, usageStatus: 'complete', costStatus: 'settled',
            costUsd: 0.00000044, pricingSnapshot: snapshot('peak', 0.44),
            breakdown: { cacheHitInputUsd: 0, cacheMissInputUsd: 0.00000044, outputUsd: 0, totalUsd: 0.00000044 },
            timestamp: '2026-08-31T09:59:59.999Z', source: 'provider_reported', redacted: true,
          },
          {
            requestPhase: 'initial',
            providerId: 'deepseek', model: 'deepseek-v4-flash',
            inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheMissTokens: 1,
            totalTokens: 1, cacheHitRate: 0, usageStatus: 'complete', costStatus: 'settled',
            costUsd: 0.00000022, pricingSnapshot: snapshot('off_peak', 0.22),
            breakdown: { cacheHitInputUsd: 0, cacheMissInputUsd: 0.00000022, outputUsd: 0, totalUsd: 0.00000022 },
            timestamp: '2026-08-31T10:00:00.000Z', source: 'provider_reported', redacted: true,
          },
        ],
        timestamp: '2026-08-31T10:00:00.000Z',
        source: 'provider_reported',
        redacted: true,
      },
      redacted: true,
    })

    expect(parseRemoteCodingAgentSummary(summary).costSummary).toMatchObject({
      costStatus: 'settled',
      costUsd: 0.00000066,
      pricingSnapshot: null,
      providerCallSettlements: [
        { requestPhase: 'analysis', pricingSnapshot: { tier: 'peak' }, costUsd: 0.00000044 },
        { requestPhase: 'initial', pricingSnapshot: { tier: 'off_peak' }, costUsd: 0.00000022 },
      ],
    })
  })
})

function snapshot(
  files: Record<string, string>,
  nodeModulesPresent = false,
  previousDependencyHash?: string,
): DependencyBootstrapSnapshot {
  return {
    files: {
      'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
      ...files,
    },
    nodeModulesPresent,
    ...(previousDependencyHash ? { previousDependencyHash } : {}),
  }
}
