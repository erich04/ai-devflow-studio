import { createHash } from 'node:crypto'
import {
  AGENT_MEMORY_RETRIEVAL_LIMIT_MAX, CODING_MEMORY_RECALL_BUDGET, selectMemoryWithinBudget,
  type AgentRuntimeScope, type Artifact, type CodingAgentRun, type CodingContextReceipt,
  type MemoryRecallBudget, type WorkflowNode, type WorkflowRun,
  type RetrievedKnowledgeManifest,
} from '@ai-devflow/shared'
import { RECALL_DEADLINE_MS } from './project-memory-rerank'
import type { LocalStore } from './local-store.js'
import {
  isProjectMemoryIdentity, PROJECT_MEMORY_ESSENTIALS_ID, PROJECT_MEMORY_IDENTITY_PREFIX, type ProjectMemoryRecallPort,
} from './project-memory-recall'

/** Local Memory is only read to re-check receipts of runs created before ADR 0030. */
export type CodingMemoryStore = Partial<Pick<LocalStore,
  'retrieveAgentMemoryRevisions' | 'hydrateAgentMemoryRevisions' | 'getAgentMemoryHead' | 'getDesktopPairingCredential' |
  'resolveLocalProjectMemoryPrincipal'>>
const projectMemoryRecall = new WeakMap<CodingMemoryStore, ProjectMemoryRecallPort>()
/** Registered by Main (ADR 0030): recall comes only from the project's Hindsight bank. */
export function registerProjectMemoryRecall(store: CodingMemoryStore, recall: ProjectMemoryRecallPort) {
  projectMemoryRecall.set(store, recall)
}
export function registeredProjectMemory(store: CodingMemoryStore) {
  return projectMemoryRecall.get(store)
}
/**
 * Re-checks recalled project memory (`pm-` identities) before it is relied on again, and
 * returns the local Memory identities that still need their own check.
 */
export async function assertProjectMemoryCurrent<T extends { id: string }>(store: CodingMemoryStore, input: {
  projectId: string; userId: string; identities: readonly T[]; recalledAt: string
}): Promise<T[]> {
  const local = input.identities.filter((identity) => !isProjectMemoryIdentity(identity.id))
  if (local.length === input.identities.length) return local
  const port = projectMemoryRecall.get(store)
  if (!port) throw new Error('Project memory verification is unavailable')
  await port.assertCurrent({ projectId: input.projectId, userId: input.userId, recalledAt: input.recalledAt,
    ids: input.identities.filter((identity) => isProjectMemoryIdentity(identity.id)).map((identity) => identity.id) })
  return local
}

export function codingPromptDigest(prompt: string): string {
  return createHash('sha256').update(prompt, 'utf8').digest('hex')
}

export async function executionScope(input: {
  store: CodingMemoryStore; projectId: string; userId: string; runtimeId: string
}): Promise<AgentRuntimeScope> {
  const pairing = await input.store.getDesktopPairingCredential?.()
  if (pairing?.localProjectId === input.projectId) {
    if (pairing.userId !== input.userId) throw new Error('Coding Memory actor does not match current pairing')
    return {
      kind: 'team', organizationId: pairing.organizationId, projectId: pairing.projectId,
      userId: pairing.userId, sessionId: pairing.tokenId, localProjectId: input.projectId,
    }
  }
  return {
    kind: 'local', organizationId: null, projectId: null, userId: input.userId,
    sessionId: `coding-session-${codingPromptDigest(input.runtimeId).slice(0, 32)}`,
    localProjectId: input.projectId,
  }
}

export type RecalledMemory = {
  scope: AgentRuntimeScope
  runtimeId: string
  /** When the memory was recalled; later edits, deletions or a clear make it stale. */
  recalledAt: string
  /** What prompts render, in order. */
  context: Array<{ id: string; revision: number; statement: string; citedOnPass?: true; regressionOnPass?:true }>
  memories: CodingContextReceipt['memories']
  /** Recalled but not attached: over the item or byte budget. */
  omittedMemoryCount: number
  /** Present when the project's memory is on (ADR 0030). */
  projectMemory?: { degraded: boolean }
}

/** Revalidate only the identities that survived prompt packing, under their original scope. */
export async function assertScopedMemoryCurrent(store: CodingMemoryStore, recalled: RecalledMemory, identities: readonly { id: string }[]) {
  if (!identities.length) return
  const { localProjectId: projectId, userId } = recalled.scope
  if (!projectId) throw new Error('Project memory scope is missing')
  const scope = await executionScope({ store, projectId, userId, runtimeId: recalled.runtimeId })
  if (JSON.stringify(scope) !== JSON.stringify(recalled.scope)) throw new Error('Project memory scope changed')
  const unchecked = await assertProjectMemoryCurrent(store, { projectId, userId, identities, recalledAt: recalled.recalledAt })
  if (unchecked.length) throw new Error('Unknown project memory identity')
}

/**
 * Project memory recall shared by the coding brief, stage Agents, Gate review and the discussion
 * bar (ADR 0030). Memory lives only in the project's Hindsight bank: when the project's memory is
 * off there is no memory, and local Memory is never consulted. Selection never splits a memory.
 */
export async function recallScopedMemory(input: {
  store: CodingMemoryStore; projectId: string; userId: string; runtimeId: string; requestId: string
  /** `intents`: the separate asks in the user's own words (`splitRecallIntents`), each recalled beside `query`. */
  query: string; intents?: readonly string[]; experience?: string; now: string; budget: MemoryRecallBudget; includeCompactConventions?: boolean; signal?: AbortSignal
}): Promise<RecalledMemory> {
  const deadline = performance.now() + RECALL_DEADLINE_MS
  const scope = await executionScope({ store: input.store, projectId: input.projectId, userId: input.userId, runtimeId: input.runtimeId })
  const port = projectMemoryRecall.get(input.store)
  const projectMemory = await port?.recall({
    projectId: input.projectId, userId: input.userId, query: input.query, budget: input.budget, ...(input.signal ? { signal: input.signal } : {}),
    ...(input.intents?.length ? { intents: input.intents } : {}), ...(input.experience && { experience: input.experience }),
  })
  if (!projectMemory) return { scope, runtimeId: input.runtimeId, recalledAt: input.now, context: [], memories: [], omittedMemoryCount: 0 }
  // The project recall port has already combined the Hindsight lists.
  // Keep the most relevant hit first. The short page competes within this entry point's
  // existing byte and item limits. Standing agreements use an independent local read.
  const page = input.includeCompactConventions && !projectMemory.degraded
    ? await port?.conventions?.({ projectId: input.projectId, userId: input.userId, compact: true, deadline, ...(input.signal ? { signal: input.signal } : {}) }) : null
  const candidates = page ? [...projectMemory.items.slice(0, 1), page, ...projectMemory.items.slice(1)] : projectMemory.items
  const selected = selectMemoryWithinBudget(candidates, (item) => item.statement, input.budget)
  const currentScope = await executionScope({ store: input.store, projectId: input.projectId, userId: input.userId, runtimeId: input.runtimeId })
  if (JSON.stringify(currentScope) !== JSON.stringify(scope)) throw new Error('Coding Context pairing changed during recall')
  return { scope, runtimeId: input.runtimeId, recalledAt: input.now,
    context: selected.map(({ id, statement, citedOnPass, regressionOnPass }) => ({ id, revision: 1, statement,
      ...(input.experience && citedOnPass === true ? { citedOnPass: true as const, ...(regressionOnPass === true && {regressionOnPass: true as const}) } : {}) })),
    memories: selected.map(({ id, contentDigest }) => ({ id, revision: 1, headVersion: 1, contentDigest })),
    omittedMemoryCount: candidates.length - selected.length,
    projectMemory: { degraded: projectMemory.degraded } }
}

/**
 * Memory for a coding brief: the project's essentials page (conventions that apply to every task,
 * ADR 0030 知识页), then what the request recalls. The page is outside the recall budget: it covers
 * conventions the request never mentions, which recall by the request cannot find.
 */
export async function recallCodingMemory(input: {
  store: CodingMemoryStore; run: WorkflowRun; codingRunId: string; userId: string; query: string; intents?: readonly string[]; experience?: string; now: string
}): Promise<RecalledMemory> {
  const deadline = performance.now() + RECALL_DEADLINE_MS
  const recalled = await recallScopedMemory({
    store: input.store, projectId: input.run.projectId, userId: input.userId,
    runtimeId: `agent-runtime-coding-${input.codingRunId}`,
    requestId: `coding-memory-${codingPromptDigest(input.codingRunId).slice(0, 32)}`,
    query: input.query, ...(input.intents ? { intents: input.intents } : {}), ...(input.experience && { experience: input.experience }), now: input.now, budget: CODING_MEMORY_RECALL_BUDGET,
  })
  if (!recalled.projectMemory) return recalled
  const conventions = await projectMemoryRecall.get(input.store)?.conventions?.({ projectId: input.run.projectId, userId: input.userId, deadline })
  if (!conventions) return recalled
  return { ...recalled,
    context: [{ id: conventions.id, revision: 1, statement: conventions.statement }, ...recalled.context],
    memories: [{ id: conventions.id, revision: 1, headVersion: 1, contentDigest: conventions.contentDigest }, ...recalled.memories] }
}
const ESSENTIALS_IDENTITY = `${PROJECT_MEMORY_IDENTITY_PREFIX}${PROJECT_MEMORY_ESSENTIALS_ID}`
/**
 * Builds a coding brief with the recalled memory. Recalled memory is kept whole in the brief, so
 * the essentials page could make a brief with large approved inputs exceed its limit; the page is
 * background, so such a brief is built without it, and `memory` (for the receipt) omits it too.
 */
export function buildWithCodingMemory<T>(recalled: RecalledMemory, build: (memoryContext: RecalledMemory['context']) => T): { brief: T; memory: RecalledMemory } {
  try { return { brief: build(recalled.context), memory: recalled } }
  catch (error) {
    if (!recalled.context.some((item) => item.id === ESSENTIALS_IDENTITY)) throw error
    const memory: RecalledMemory = { ...recalled,
      context: recalled.context.filter((item) => item.id !== ESSENTIALS_IDENTITY),
      memories: recalled.memories.filter((item) => item.id !== ESSENTIALS_IDENTITY),
      omittedMemoryCount: recalled.omittedMemoryCount + 1 }
    return { brief: build(memory.context), memory }
  }
}

const MAX_QUERY_PATHS = 24

/**
 * Recall query for a coding brief: the request and instruction plus the node and the
 * Gate-approved clarification/design (title, summary and cited repository paths).
 */
export function buildCodingMemoryQuery(input: {
  run: WorkflowRun; node: WorkflowNode; userInstruction: string; artifacts: readonly Artifact[]
}): string {
  const approvedIds = new Set(input.run.nodes
    .filter((node) => node.kind === 'gate' && node.status === 'success' && (node.stage === 'clarify' || node.stage === 'design'))
    .flatMap((node) => node.artifactIds))
  const approved = input.artifacts.filter((artifact) => artifact.runId === input.run.id && approvedIds.has(artifact.id) &&
    (artifact.kind === 'clarification' || artifact.kind === 'design'))
  const citedPaths = [...new Set(approved.flatMap((artifact) => [
    ...(artifact.clarificationRevision?.repositoryFindings?.citations ?? []),
    ...(artifact.designEvidence?.repositoryFindings?.citations ?? []),
  ].map((citation) => citation.path)))].slice(0, MAX_QUERY_PATHS)
  return [
    input.run.request, input.userInstruction, input.node.title, input.node.subtitle,
    ...approved.map((artifact) => `${artifact.title}\n${artifact.summary}`),
    citedPaths.join(' '),
  ].filter((part) => part.trim().length > 0).join('\n')
}

export async function assertCodingContextCurrent(input: {
  store: CodingMemoryStore; codingRun: CodingAgentRun; now: string
  assertRetrievedKnowledgeCurrent?: (manifest: RetrievedKnowledgeManifest) => Promise<void>
}): Promise<void> {
  const receipt = input.codingRun.contextReceipt
  // Historical runs never claimed Memory attachment. Their original recovery contract remains valid.
  if (!receipt) return
  if (receipt.stateVersion !== 1 || receipt.runId !== input.codingRun.runId ||
      receipt.nodeId !== input.codingRun.nodeId || receipt.scope.localProjectId !== input.codingRun.projectId ||
      receipt.promptDigest !== codingPromptDigest(input.codingRun.prompt)) {
    throw new Error('Coding Context receipt does not match the persisted brief')
  }
  const scope = await executionScope({
    store: input.store, projectId: input.codingRun.projectId,
    userId: input.codingRun.requestedBy, runtimeId: receipt.runtimeId,
  })
  if (JSON.stringify(scope) !== JSON.stringify(receipt.scope)) throw new Error('Coding Context pairing changed; start a new run')
  const retrieved = receipt.knowledgeContext?.retrievedKnowledge
  if (retrieved?.references.length) {
    if (retrieved.scope.projectId !== input.codingRun.projectId || retrieved.scope.userId !== input.codingRun.requestedBy) {
      throw new Error('Coding retrieved knowledge scope does not match the persisted brief')
    }
    if (!input.assertRetrievedKnowledgeCurrent) throw new Error('Coding retrieved knowledge verification is unavailable')
    await input.assertRetrievedKnowledgeCurrent(retrieved)
  }
  let localMemories: CodingContextReceipt['memories']
  try {
    // The brief and its recall are made when the run is created.
    localMemories = await assertProjectMemoryCurrent(input.store, { projectId: input.codingRun.projectId,
      userId: input.codingRun.requestedBy, identities: receipt.memories, recalledAt: input.codingRun.startedAt })
  } catch {
    throw new Error('Coding Memory changed, expired or was deleted; start a new run with current Context')
  }
  if (localMemories.length === 0) return
  if (!input.store.retrieveAgentMemoryRevisions || !input.store.getAgentMemoryHead) {
    throw new Error('Coding Memory store is unavailable')
  }
  const request = {
    stateVersion: 1, id: `coding-memory-check-${codingPromptDigest(input.codingRun.id).slice(0, 32)}`,
    scope, runtimeId: receipt.runtimeId, limit: AGENT_MEMORY_RETRIEVAL_LIMIT_MAX, requestedAt: input.now,
  } as const
  const current = input.store.hydrateAgentMemoryRevisions
    ? await input.store.hydrateAgentMemoryRevisions(request, localMemories.map((m) => m.id))
    : await input.store.retrieveAgentMemoryRevisions(request)
  for (const identity of localMemories) {
    const revision = current.find((item) => item.id === identity.id)
    const head = await input.store.getAgentMemoryHead(identity.id)
    if (!revision || !head || head.status !== 'active' || head.version !== identity.headVersion ||
        revision.revision !== identity.revision || revision.contentDigest !== identity.contentDigest) {
      throw new Error('Coding Memory changed, expired or was deleted; start a new run with current Context')
    }
  }
}
