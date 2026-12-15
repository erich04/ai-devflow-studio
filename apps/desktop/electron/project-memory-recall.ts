import { createHash } from 'node:crypto'
import { rankMemoryByRelevance, tokenizeMemoryText, type DiscussionSearchStats, validateStandingText, PROJECT_MEMORY_ESSENTIALS_MAX_BYTES, RECALL_INTENTS_MAX, redactSensitiveText, selectMemoryWithinBudget, type ProjectMemoryRetrievalSettings, type ProjectMemoryRecallStats, type MemoryRecallBudget, type ProjectMemoryConfiguration } from '@ai-devflow/shared'
import { HindsightError, type HindsightClient, type HindsightMemory } from './hindsight-client'
import { RECALL_DEADLINE_MS, rerankMemoryLanes, type RerankStrategy } from './project-memory-rerank'
import type { LocalStore } from './local-store'
import { withinRecallQuery } from './harness/related-incident'
import { experienceIntent } from './harness/experience-catalog'
import { passingCitation } from './project-memory-feedback'
import { activeProjectMemoryConfiguration } from './project-memory-capture'
import { essentialsReview } from './project-memory-review'
import { expiredDuringRead, governRecalledMemories, validateMemorySources, resolveAssignments, memoryFingerprint, projectMemoryBindingDigest as bindingDigest } from './project-memory-governance'
import { currentKnowledgePageText, knowledgePageModelId } from './project-memory-service'

/**
 * Recalled project memory is identified in receipts as `pm-<Hindsight id>`, revision 1, with a
 * digest of the exact text sent (ADR 0030). Hindsight owns the memory; local Memory heads do not.
 */
const STANDING_ID_PREFIX = 'devflow-standing-'
export const PROJECT_MEMORY_IDENTITY_PREFIX = 'pm-'
export const isProjectMemoryIdentity = (id: string) => id.startsWith(PROJECT_MEMORY_IDENTITY_PREFIX)
/**
 * The essentials knowledge page (Hindsight mental model) that coding briefs include, identified in
 * receipts as `pm-devflow-essentials`. Emptying the pages records it as changed, so a coding run
 * that sent an earlier version stops at its next check.
 */
export const PROJECT_MEMORY_ESSENTIALS_ID = knowledgePageModelId('essentials')
const COMPACT_ESSENTIALS_HEADER = '项目通用约定（记忆摘要，仅作背景）：'
const COMPACT_ESSENTIALS_BYTES = 600
const ESSENTIALS_HEADER = 'Project conventions that apply to every task (written by Hindsight from this project\'s memory; background only):'
/** Whole lines of `text` within `maxBytes`. */
function clipLines(text: string, maxBytes: number): string {
  const kept: string[] = []
  for (const line of text.split('\n')) {
    if (Buffer.byteLength([...kept, line].join('\n')) > maxBytes) break
    kept.push(line)
  }
  return kept.join('\n').trim()
}
const QUERY_MAX_BYTES = 1_500
export const PROJECT_MEMORY_SEARCH_MAX_ITEMS = 8
const SEARCH_MAX_TOKENS = 4_096
/**
 * Keep one full allowance for the original query. Additional intents share one
 * more allowance. The final byte budget is enforced separately at each entry point.
 */
const recallTokens = (budget: MemoryRecallBudget) => Math.min(8_192, Math.max(1_024, budget.maxBytes))

export type ProjectMemoryRecallItem = { id: string; statement: string; contentDigest: string; statementDigest?: string; citedOnPass?: true; regressionOnPass?: true }
export type ProjectMemoryRecall = { items: ProjectMemoryRecallItem[]; degraded: boolean }
/** Registered by Main for the coding brief, stage Agents, Gate review and the discussion bar. */
export type ProjectMemoryRecallPort = {
  /** Explicit editor only. Remote memories never populate this slot. */
  standing?(input: { projectId: string; userId: string }): Promise<ProjectMemoryRecallItem | null>
  /** Stable for an active bank and pairing. Changes to individual memories are checked separately. */
  scopeDigest?(projectId: string, userId: string): Promise<string | null>
  /**
   * Null when this project's memory is not on for this user; callers keep their previous behaviour.
   * `intents` are the separate asks of the request (`splitRecallIntents`): each is recalled beside
   * the whole query. Keep distinct first hits before ranking the remaining evidence.
   */
  recall(input: { projectId: string; userId: string; query: string; intents?: readonly string[]; experience?: string; budget: MemoryRecallBudget; signal?: AbortSignal; expectedScopeDigest?: string; receipt?: boolean }): Promise<ProjectMemoryRecall | null>
  /**
   * Throws when memory recalled at `recalledAt` should no longer be used: the project's memory
   * was turned off, changed owner or was cleared, or one of these memories was edited or deleted.
   */
  assertCurrent(input: { projectId: string; userId: string; ids: readonly string[]; recalledAt: string }): Promise<void>
  /** A whole-line excerpt of the essentials page, or null when unavailable. */
  conventions?(input: { projectId: string; userId: string; compact?: boolean; deadline?: number; signal?: AbortSignal }): Promise<ProjectMemoryRecallItem | null>
}

function clipQuery(query: string): string {
  const bytes = new Uint8Array(QUERY_MAX_BYTES)
  const { written } = new TextEncoder().encodeInto(redactSensitiveText(query.trim()).value, bytes)
  return new TextDecoder().decode(bytes.subarray(0, written)).trim()
}
// Observation consolidation can omit the literal or reason someone is
// looking up. For source lookups let matching facts compete at the same cost.
// Keep the server's deduplication for broad natural-language questions.
export function preferObservationsFor(query: string) {
  const source = /原始记录|原始事实|原文|出处|来源|证据|依据|溯源|\b(?:provenance|sources?|evidence|verbatim|citations?)\b/iu
  // A bare code key usually asks for its current value. Superseded raw
  // values often have the same spelling. Quoted keys or requests for the
  // original source still let the facts compete.
  const trimmed = query.trim()
  if (!source.test(trimmed) && codeLiterals(trimmed).has(trimmed)) return true
  const identifier = /\b[a-zA-Z]*[a-z][A-Z][a-zA-Z\d_]*\b|\b[A-Z]+_[A-Z\d_]+\b|`[^`\n]{2,128}`|\b[\w-]{2,}\.[a-zA-Z]{1,8}\b/gu
  const literals = new Set(query.match(identifier))
  const rationale = /为什么|为何|原因|取舍|理由|动机|\b(?:why|reason|rationale|because)\b/iu
  return !(source.test(query) || literals.size > 1 ||
    (literals.size === 1 && (literals.has(trimmed) || rationale.test(query))))
}

function recallRequest(query: string, maxTokens: number) {
  return { query, maxTokens, ...(!preferObservationsFor(query) && { preferObservations: false }) }
}

export function planMemoryRecall(query: string, intents: readonly string[], budget: MemoryRecallBudget, experience?: string) {
  const original = clipQuery(query)
  if (!original) return []
  const asks = new Set<string>()
  for (const intent of intents) {
    const text = clipQuery(intent)
    if (text && text !== original) asks.add(text)
    if (asks.size >= RECALL_INTENTS_MAX) break
  }
  // A long brief can bury its one explicit question. Reuse spare intent capacity only.
  // Preserve the whole brief as the primary authority and never displace a caller's intent.
  if (Buffer.byteLength(original) >= 768 && asks.size < RECALL_INTENTS_MAX) {
    const questions = original.split(/\r?\n/u).map(line => line.trim()).filter(line =>
      line.length >= 6 && Buffer.byteLength(line) <= 384 && /^[^?？]+[?？]$/u.test(line))
    if (questions.length === 1 && questions[0] !== original) asks.add(questions[0]!)
  }
  // The primary and every user topic stay in the plan. If all slots are
  // occupied, only a matching coding directive may carry a regression hint.
  // Do not expand direct questions, source lookups, or an already clipped brief.
  const probe = experience && Buffer.byteLength(query.trim()) <= QUERY_MAX_BYTES && clipQuery(experience)
  const topics = [...asks]
  if (probe && withinRecallQuery(probe, original) && probe !== original && !asks.has(probe)) {
    if (topics.length < RECALL_INTENTS_MAX) topics.push(probe)
    else {
      const task = topics.findIndex(topic =>
        /^(?:请|请先|需要|please\s+)?(?:修复|修正|调整|实现|添加|改进|新增|支持|优化|fix\b|repair\b|update\b|implement\b|add\b|improve\b)/iu.test(topic) &&
        !/[?？]/u.test(topic) && !original.includes(topic + '？') && !original.includes(topic + '?') &&
        preferObservationsFor(topic) && experienceIntent(topic) === probe &&
        Buffer.byteLength(topic + '\n' + probe) <= QUERY_MAX_BYTES)
      if (task !== -1) topics[task] += '\n' + probe
    }
  }
  const tokens = recallTokens(budget)
  return [recallRequest(original, tokens), ...topics.map((text, index) =>
    recallRequest(text, Math.floor(tokens / topics.length) + (index < tokens % topics.length ? 1 : 0)))]
}
const DAY_MS = 86_400_000
/** How long ago a recorded day was, in whole days by UTC calendar: "今天" or "N 天前". */
export function memoryAge(date: string, now: Date = new Date()): string {
  const days = Math.floor((Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - Date.parse(`${date}T00:00:00Z`)) / DAY_MS)
  return !Number.isFinite(days) || days <= 0 ? '今天' : `${days} 天前`
}
/**
 * One line with its kind, the day it was recorded and how long ago that was, so a model can weigh
 * consolidated beliefs against single facts and treat an old fact as a record, not current state.
 */
export function projectMemoryStatement(memory: HindsightMemory, now: Date = new Date()): string {
  const date = memory.occurredAt ? memory.occurredAt.slice(0, 10) : ''
  const kind = memory.type === 'observation' ? 'observation' : `fact${date ? ` ${date}，${memoryAge(date, now)}` : ''}`
  return `[${kind}] ${redactSensitiveText(memory.text).value.replace(/\s+/gu, ' ').trim()}`
}
// A shared entity such as "worker" does not mean a new timeout replaces a
// concurrency limit. Only veto the tie-break when both quantities are typed.
function quantityKinds(text: string): Set<string> {
  const kinds = new Set<string>()
  const units = /[0-9]{1,16}(?:\.[0-9]{1,8})?\s{0,6}(毫秒|秒钟?|分钟|小时|天|ms\b|s\b|milliseconds?\b|seconds?\b|minutes?\b|hours?\b|days?\b|px\b|像素|(?:[kmgt]i?)?b\b|字节|%|％|jobs?\b|条|行|次|个)/giu
  for (const [, raw] of text.matchAll(units)) {
    const unit = raw!.toLowerCase()
    if (/^(?:毫秒|秒钟?|分钟|小时|天|ms|s|milliseconds?|seconds?|minutes?|hours?|days?)$/u.test(unit)) kinds.add('duration')
    else if (/^(?:px|像素)$/u.test(unit)) kinds.add('pixels')
    else if (/^(?:字节|[kmgt]?i?b)$/u.test(unit)) kinds.add('bytes')
    else if (/^[%％]$/u.test(unit)) kinds.add('percentage')
    else kinds.add('count')
  }
  return kinds
}
// A shared service and unit do not make readTimeout and writeTimeout the
// same setting. Match complete, case-sensitive keys even next to Han text.
export function codeLiterals(value: string) {
  const tokens = value.match(/[a-zA-Z0-9_]+(?:[.-][a-zA-Z0-9_]+)*/gu) ?? []
  return new Set(tokens.filter(key => /[a-zA-Z]/u.test(key) && /[_.]|[a-z][A-Z]/u.test(key)))
}
// Use only for a tool explicitly looking up a single key. Free text can
// still discover related decisions, aliases and longer identifiers.
export function codingMemoryMatcher(query: string) {
  const key = query.trim()
  if (!codeLiterals(key).has(key)) return () => true
  return (statement: string) => codeLiterals(statement).has(key)
}

const historicalQuestion = /原来|之前|曾经|最初|历史|当时|以前|上次|为什么|为何|原因|\b(?:history|historical|before|previous(?:ly)?|original(?:ly)?|why|when|used to)\b/iu
function revisionAnchors(value: string) {
  const anchors = value.match(/\b[a-z]+(?:[-_.][a-z]+){1,5}\b|\d+(?:\.\d+)?\s{0,5}(?:次|秒|行|条|个|像素|毫秒|ms\b|s\b|px\b|jobs?\b|seconds?\b|times\b)/gu) ?? []
  return new Set(anchors.map(anchor => anchor.replace(/\s+/gu, '')))
}
/**
 * Prefer a close explicit correction, but preserve every earlier version.
 * A previous observation (or a match below #2) requires stronger evidence:
 * a later timestamp, two shared topic terms and a shared quantity or literal.
 * Never infer a timeline for a history or rationale query.
 */
export function preferNearbyRevision(query: string, hits: readonly HindsightMemory[], now = Date.now()) {
  const fact = hits[0]
  if (hits.length < 2 || !fact?.occurredAt || !(now - Date.parse(fact.occurredAt) >= 7 * DAY_MS) ||
      historicalQuestion.test(query)) return hits
  const source = redactSensitiveText(fact.text).value
  const previous = source.toLowerCase()
  const requested = codeLiterals(query)
  const shared = [...codeLiterals(source)].filter(key => requested.has(key))
  const terms = new Set<string>()
  for (const [, pair, word] of query.toLowerCase().matchAll(/(?=([\p{Script=Han}]{2}))|\b([a-z][a-z0-9_-]{3,})\b/gu)) {
    const term = (pair ?? word)!
    if (/^(?:this|that|with|what|does|many|from|have|current|should|which|will|现在|当前|多少|什么)$/u.test(term)) continue
    terms.add(term)
  }
  if (!terms.size) return hits
  const priorKinds = quantityKinds(previous)
  for (let i = 1; i < Math.min(6, hits.length); i++) {
    const revision = hits[i]!
    if (revision.type !== 'observation') continue
    if (revision.occurredAt !== undefined) {
      const when = Date.parse(revision.occurredAt)
      if (!(when >= Date.parse(fact.occurredAt) && when <= now)) continue
    }
    const statement = redactSensitiveText(revision.text).value
    if (shared.length) {
      const next = codeLiterals(statement)
      if (shared.some(key => !next.has(key))) continue
    }
    const text = statement.toLowerCase()
    if (!/取代|替代|推翻|改为|改成|调整为|变更为|不再|现行|最终定为|\b(?:replac(?:es?|ed|ing)|supersed(?:es?|ed|ing)|changed to|now uses?|no longer|final decision)\b/iu.test(text)) continue
    const matches = [...terms].filter(term => text.includes(term))
    if (!matches.length) continue
    const nextKinds = quantityKinds(text)
    if (priorKinds.size && nextKinds.size && ![...priorKinds].some(unit => nextKinds.has(unit))) continue
    if (i > 1 || fact.type === 'observation') {
      if (matches.filter(term => previous.includes(term)).length < 2 || !revision.occurredAt || !(Date.parse(revision.occurredAt) > Date.parse(fact.occurredAt))) continue
      const updated = revisionAnchors(text)
      if (![...revisionAnchors(previous)].some(anchor => updated.has(anchor))) continue
    }
    return [revision, ...hits.slice(0, i), ...hits.slice(i + 1)]
  }
  return hits
}
// Move a single exact match forward without filling the brief with repetitions
// of the same key. Broad task descriptions and historical queries retain the
// server's semantic ordering. Apply this before cross-intent conflict checks.
export function rankMemoryCandidates(query: string, hits: readonly HindsightMemory[], now = Date.now()) {
  const revised = preferNearbyRevision(query, hits, now)
  const unchanged = { items: revised, revisionPromoted: revised !== hits, literalPromoted: false }
  if (revised.length < 2 || query.length > 256 || historicalQuestion.test(query)) return unchanged
  const identifiers = codeLiterals(query)
  const [key] = identifiers
  if (identifiers.size !== 1 || !key) return unchanged
  const index = revised.slice(0, 16).findIndex(item => codeLiterals(redactSensitiveText(item.text).value).has(key))
  if (index <= 0) return unchanged
  return { ...unchanged, literalPromoted: true,
    items: [revised[index]!, ...revised.slice(0, index), ...revised.slice(index + 1)] }
}

// Keep retrieval and offline evaluation on the same ordering policy.
// A local scorer must not undo an exact match or a revision promotion.
export function prepareMemoryLane(
  query: string,
  hits: readonly HindsightMemory[],
  wholeRequestWithIntents: boolean,
  now = Date.now(),
) {
  const lane = rankMemoryCandidates(query, hits, now)
  return {
    ...lane,
    query,
    protected:
      wholeRequestWithIntents ||
      lane.revisionPromoted ||
      lane.literalPromoted ||
      historicalQuestion.test(query) ||
      codeLiterals(query).size > 0,
  }
}

/** Respect best rank before using reciprocal rank to break ties. Even a
 * three-way consensus far down long recall lists must not displace the first
 * few hits of a single intent. At rank 1 preserve the original intent order.
 * Only an exact ID votes across queries. Repeated text does not create votes. */
export function fuseRecalledMemories(lists: readonly (readonly HindsightMemory[])[]) {
  type Candidate = { memory: HindsightMemory; rank: number; lane: number; score: number }
  const provenance = (memory:HindsightMemory) => JSON.stringify([memory.revision,
    memory.supports?.map(fact => JSON.stringify([fact.id,fact.documentId,fact.revision,fact.text])).sort()])
  const entries = new Map<string, Candidate>()
  const conflicts = new Set<string>()
  lists.forEach((list, lane) => {
    const voted = new Set<string>()
    list.forEach((memory, rank) => {
      const prior = entries.get(memory.id)
      if (prior) {
        const old = prior.memory
        if (memory.text !== old.text || memory.type !== old.type || memory.occurredAt !== old.occurredAt || memory.documentId !== old.documentId ||
            provenance(memory)!==provenance(old))
          conflicts.add(memory.id)
      }
      if (voted.has(memory.id)) return
      voted.add(memory.id)
      const score = (prior?.score ?? 0) + 1 / (4 + rank + 1)
      if (prior && prior.rank <= rank) prior.score = score
      else entries.set(memory.id, { memory, rank, lane, score })
    })
  })
  const ranked = [...entries.values()].filter(c => !conflicts.has(c.memory.id)).sort((a, b) =>
    a.rank - b.rank || (a.rank > 0 ? b.score - a.score : 0) || a.lane - b.lane)
  const seen = new Set<string>()
  const memories: HindsightMemory[] = []
  for (const { memory } of ranked) {
    const text = redactSensitiveText(memory.text).value.normalize('NFC').replace(/\s+/gu, ' ').trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    memories.push(memory)
  }
  return { memories, conflictingIds: conflicts.size }
}
export function mergeRecalledMemories(lists: readonly (readonly HindsightMemory[])[]) {
  return fuseRecalledMemories(lists).memories
}
export function projectMemoryIdentity(memory: Pick<HindsightMemory, 'id'>, statement: string): ProjectMemoryRecallItem {
  return { id: `${PROJECT_MEMORY_IDENTITY_PREFIX}${memory.id}`, statement,
    contentDigest: `sha256:${createHash('sha256').update(statement, 'utf8').digest('hex')}` }
}

/** A broken adapter cannot consume the next model turn's budget. Parent cancellation still propagates. */
async function readBefore<T>(deadline: number, signal: AbortSignal | undefined, read: (bounded: AbortSignal) => Promise<T>): Promise<T> {
  signal?.throwIfAborted()
  const remaining = Math.floor(deadline - performance.now())
  if (remaining <= 0) throw new HindsightError('timeout')
  const timer = new AbortController()
  const combined = signal ? AbortSignal.any([timer.signal, signal]) : timer.signal
  const timeout = setTimeout(() => timer.abort(new HindsightError('timeout')), remaining)
  let aborted: (() => void) | undefined
  try {
    const cancelled = new Promise<never>((_, reject) => {
      aborted = () => reject(combined.reason)
      combined.addEventListener('abort', aborted, { once: true })
    })
    return await Promise.race([cancelled, read(combined)])
  } finally {
    clearTimeout(timeout)
    if (aborted) combined.removeEventListener('abort', aborted)
  }
}

type RecallStore = Partial<Pick<LocalStore,'discussionSearchSources'>> & Pick<LocalStore, 'getDesktopPairingCredential' | 'resolveLocalProjectMemoryPrincipal' | 'getProjectMemoryConfiguration' | 'currentProjectMemorySources'>
export function createProjectMemoryRecall(deps: {
  store: RecallStore
  transportAvailable: boolean
  reranker?: RerankStrategy
  client(configuration: ProjectMemoryConfiguration): Promise<HindsightClient>
  onDegraded?(reason: string): void
}) {
  const searches = new Map<string, DiscussionSearchStats>()
  const recent = new Map<string, ProjectMemoryRecallStats>()
  function scopeKey(c: ProjectMemoryConfiguration) {
    return createHash('sha256').update(JSON.stringify([c.projectId, c.ownerUserId, c.pairingBinding, c.endpoint, c.bankId, c.generation, c.updatedAt, c.evidenceRevision])).digest('hex')
  }
  async function active(projectId: string, userId?: string) {
    if (!deps.transportAvailable) return null
    const configuration = await activeProjectMemoryConfiguration(deps.store, projectId)
    return configuration && (userId === undefined || configuration.ownerUserId === userId) ? configuration : null
  }
  // A request can finish after a clear, edit, re-pairing or endpoint change.
  async function stillCurrent(previous: ProjectMemoryConfiguration, ids: readonly string[]) {
    const current = await active(previous.projectId, previous.ownerUserId)
    return current !== null && current.bankId === previous.bankId && current.endpoint === previous.endpoint &&
      current.generation === previous.generation && current.clearedAt === previous.clearedAt &&
      current.evidenceRevision === previous.evidenceRevision &&
      JSON.stringify(current.pairingBinding) === JSON.stringify(previous.pairingBinding) &&
      ids.every(id => current.changedMemories?.[id] === previous.changedMemories?.[id])
  }
  async function query(configuration: ProjectMemoryConfiguration, ask: ReturnType<typeof recallRequest>, signal?: AbortSignal, deadline = performance.now() + RECALL_DEADLINE_MS) {
    try {
      const memories = await readBefore(deadline, signal, async bounded => {
        const client = await deps.client(configuration)
        bounded.throwIfAborted()
        const hits = await client.recallMemories(configuration.bankId, { ...ask, signal: bounded })
        bounded.throwIfAborted()
        return validateMemorySources(deps.store, configuration, hits.filter(item => !item.id.startsWith(STANDING_ID_PREFIX) && item.id!==PROJECT_MEMORY_ESSENTIALS_ID))
      })
      return { memories: memories.items, withheld:memories.withheld, degraded: false }
    } catch (error) {
      signal?.throwIfAborted()
      // Memory is background: an unavailable Hindsight never blocks the work that asked for it.
      deps.onDegraded?.(error instanceof HindsightError ? error.message : 'recall_failed')
      return { memories: [] as HindsightMemory[], withheld:0, degraded: true, timedOut: error instanceof HindsightError && error.code === 'timeout' }
    }
  }
  return {
    async inspectRetrieval(projectId: string): Promise<ProjectMemoryRetrievalSettings> {
      const configuration = await active(projectId)
      if (!configuration) throw new Error('当前项目记忆未启用或归属已更改。')
      const client = await deps.client(configuration)
      const { graph, reranking } = await client.memoryRetrieval(configuration.bankId)
      if (!await stillCurrent(configuration, [])) throw new Error('查询期间项目记忆已变更。')
      return { graph, reranking, local: deps.reranker === 'lexical' ? 'lexical' : deps.reranker ? 'apple' : 'off' }
    },
    async standing(input: { projectId: string; userId: string }) {
      const agreement = (await active(input.projectId, input.userId))?.standingAgreement
      if (!agreement?.text) return null
      validateStandingText(agreement.text)
      return projectMemoryIdentity({ id: STANDING_ID_PREFIX + agreement.revision }, agreement.text)
    },
    async scopeDigest(projectId: string, userId: string) {
      const c = await active(projectId, userId)
      return c ? bindingDigest(c) : null
    },
    lastSearch(configuration: ProjectMemoryConfiguration) {
      const stats=configuration.enabled && searches.get(scopeKey(configuration))
      return stats ? {...stats} : undefined
    },
    lastRecall(configuration: ProjectMemoryConfiguration) {
      const stats = configuration.enabled && recent.get(scopeKey(configuration))
      return stats ? { ...stats } : undefined
    },
    async recall(input: Parameters<ProjectMemoryRecallPort['recall']>[0]): Promise<ProjectMemoryRecall | null> {
      const configuration = await active(input.projectId, input.userId)
      if (!configuration || !input.query.trim()) return configuration ? { items: [], degraded: false } : null
      if (input.expectedScopeDigest !== undefined && input.expectedScopeDigest !== bindingDigest(configuration)) return null
      const plan = planMemoryRecall(input.query, input.intents ?? [], input.budget, input.experience)
      if (!plan.length) return { degraded: false, items: [] }
      input.signal?.throwIfAborted()
      const readAt = Date.now()
      const start = performance.now()
      const results = await Promise.all(plan.map(item => query(configuration, item, input.signal, start + RECALL_DEADLINE_MS - 25)))
      const all = results.flatMap(item => item.memories)
      const primaryFailed = results[0]!.degraded
      const compatible = new Set(resolveAssignments(all,configuration))
      const lanes = results.map((item, index) =>
        prepareMemoryLane(plan[index]!.query, item.memories.filter((hit) => compatible.has(hit)), index === 0 && plan.length > 1),
      )
      const primaryStatus = primaryFailed ? (results[0]!.timedOut ? 'timeout' : 'failed') : results[0]!.memories.length ? 'hits' : 'empty'
      const reranked = await rerankMemoryLanes(lanes, primaryFailed ? undefined : deps.reranker, start, input.signal)
      const { memories, conflictingIds } = fuseRecalledMemories(reranked.lists)
      const items = primaryFailed ? [] : memories.map(memory => ({ ...projectMemoryIdentity(memory, projectMemoryStatement(memory)),
        ...(input.experience && passingCitation(configuration, memory.id, memoryFingerprint(memory.text))),
        ...(input.receipt ? {statementDigest:memoryFingerprint(memory.text)} : {}) }))
      if (!await stillCurrent(configuration, all.map(memory => memory.id)) || expiredDuringRead(configuration,readAt)) return { degraded: true, items: [] }
      input.signal?.throwIfAborted()
      const key = scopeKey(configuration)
      recent.delete(key)
      if (recent.size >= 64) recent.delete(recent.keys().next().value!)
      recent.set(key, { primaryStatus, ...reranked.stats, queries: plan.length, failedQueries: results.filter(item => item.degraded).length, primaryFailed,
        tokenLimit: plan.reduce((sum, item) => sum + item.maxTokens, 0), candidates: all.length,
        withheld: results.reduce((n,item)=>n+item.withheld,all.length-compatible.size), uniqueItems: memories.length, conflictingIds,
        revisionPromotions: lanes.filter(lane => lane.revisionPromoted).length,
        literalPromotions: lanes.filter(lane => lane.literalPromoted).length,
        fitItems: selectMemoryWithinBudget(items, item => item.statement, input.budget).length,
        elapsedMs: Math.round(performance.now() - start) })
      return { degraded: primaryFailed, items }
    },
    async assertCurrent(input: Parameters<ProjectMemoryRecallPort['assertCurrent']>[0]): Promise<void> {
      const configuration = await active(input.projectId, input.userId)
      if (!configuration) throw new Error('Project memory was turned off or changed owner')
      const agreement = configuration.standingAgreement
      if (input.ids.some(id => id.startsWith(PROJECT_MEMORY_IDENTITY_PREFIX + STANDING_ID_PREFIX) &&
          (!agreement?.text || id !== PROJECT_MEMORY_IDENTITY_PREFIX + STANDING_ID_PREFIX + agreement.revision))) {
        throw new Error('Standing agreement was edited or deleted')
      }
      const recalledAt = Date.parse(input.recalledAt)
      if (!Number.isFinite(recalledAt)) throw new Error('Project memory recall time is unknown')
      const changedSince = (time: string | undefined) => time !== undefined && Date.parse(time) >= recalledAt
      if (expiredDuringRead(configuration,recalledAt)) throw new Error('Project memory review expired')
      if (changedSince(configuration.evidenceChangedAt)) throw new Error('Project memory sources have changed')
      if (changedSince(configuration.clearedAt)) throw new Error('Project memory was cleared')
      if (input.ids.some((id) => changedSince(configuration.changedMemories?.[id.slice(PROJECT_MEMORY_IDENTITY_PREFIX.length)]))) {
        throw new Error('A recalled memory was edited or deleted')
      }
    },
    async conventions(input: { projectId: string; userId: string; compact?: boolean; deadline?: number; signal?: AbortSignal }): Promise<ProjectMemoryRecallItem | null> {
      const configuration = await active(input.projectId, input.userId)
      if (!configuration) return null
      try {
        const pages = await readBefore(input.deadline ?? performance.now() + RECALL_DEADLINE_MS, input.signal, async bounded => {
          const client = await deps.client(configuration)
          bounded.throwIfAborted()
          return client.listMentalModels(configuration.bankId, bounded)
        })
        const page = pages.find((model) => model.id === PROJECT_MEMORY_ESSENTIALS_ID)
        if (!await stillCurrent(configuration, [PROJECT_MEMORY_ESSENTIALS_ID]) || !essentialsReview(configuration,page)?.approved) return null
        const header = input.compact ? COMPACT_ESSENTIALS_HEADER : ESSENTIALS_HEADER
        const limit = input.compact ? COMPACT_ESSENTIALS_BYTES - Buffer.byteLength(header) - 1 : PROJECT_MEMORY_ESSENTIALS_MAX_BYTES
        const text = clipLines(redactSensitiveText(currentKnowledgePageText(configuration, page)).value.trim(), limit)
        return text ? projectMemoryIdentity({ id: PROJECT_MEMORY_ESSENTIALS_ID }, `${header}\n${text}`) : null
      } catch (error) {
        input.signal?.throwIfAborted()
        // Background like any recall: an unavailable page never blocks the brief.
        deps.onDegraded?.(error instanceof HindsightError ? error.message : 'essentials_failed')
        return null
      }
    },
    /** The discussion bar's `memory_search` tool. */
    async search(input: { projectId: string; query: string; limit: number; signal?: AbortSignal }) {
      const configuration = await active(input.projectId)
      if (!configuration) return null
      const readAt=Date.now()
      const started = performance.now()
      const deadline = started + RECALL_DEADLINE_MS
      const text = clipQuery(input.query)
      const max = Math.min(PROJECT_MEMORY_SEARCH_MAX_ITEMS, input.limit)
      if (!text || !Number.isSafeInteger(max) || max < 1) return { items: [] }
      // Reserve the last second for an independent, read-only list of valid
      // facts. The optional path never runs after a denial or a transport failure.
      const result = await query(
        configuration,
        recallRequest(text, SEARCH_MAX_TOKENS),
        input.signal,
        deps.store.discussionSearchSources ? deadline - 1000 : deadline,
      )
      input.signal?.throwIfAborted()
      const primary = result.degraded
        ? result.timedOut
          ? 'timeout'
          : 'failed'
        : result.memories.length
          ? 'hits'
          : 'empty'
      let fallback: DiscussionSearchStats['fallback'] = 'unused'
      let sourceMatch = false
      let hits = resolveAssignments(result.memories,configuration)
      let withheld = result.withheld + result.memories.length - hits.length
      const sources = deps.store.discussionSearchSources?.bind(deps.store)
      if (
        (primary === 'timeout' || primary === 'empty') &&
        sources &&
        !redactSensitiveText(input.query).redacted &&
        text.length >= 2 &&
        tokenizeMemoryText(text).length
      ) {
        try {
          const recovered = await readBefore(deadline, input.signal, async (bounded) => {
            if (!(await stillCurrent(configuration, []))) return
            const client = await deps.client(configuration)
            bounded.throwIfAborted()
            // No raw query in URLs or access logs. No graph, reranker, write,
            // model call or unbounded pagination. A partial page set is ignored.
            const siblings = new AbortController()
            const signal = AbortSignal.any([siblings.signal, bounded])
            const pages = await Promise.all(
              (['observation', 'world', 'experience'] as const).map((type) =>
                client.listMemories(configuration.bankId, { type, offset: 0, limit: 32, signal }),
              ),
            ).finally(() => siblings.abort())
            bounded.throwIfAborted()
            const valid = await sources(configuration.projectId, configuration.bankId, text)
            bounded.throwIfAborted()
            const linked = new Set(valid.documentIds)
            const match = codingMemoryMatcher(text)
            const candidates = mergeRecalledMemories(pages.map((page) => page.items)).filter(
              (item) =>
                item.documentId &&
                linked.has(item.documentId) &&
                !item.id.startsWith(STANDING_ID_PREFIX) && item.id!==PROJECT_MEMORY_ESSENTIALS_ID &&
                Buffer.byteLength(item.text) <= 2048 &&
                match(item.text),
            )
            const eligible = await governRecalledMemories(deps.store, configuration, candidates)
            bounded.throwIfAborted()
            withheld += eligible.withheld
            const minMatchedTerms = Math.min(2, new Set(tokenizeMemoryText(text)).size)
            const ranked = rankMemoryByRelevance(eligible.items, text, (item) => redactSensitiveText(item.text).value, {
              minMatchedTerms,
            })
            return { items: ranked.map((hit) => hit.item), sourceMatch: valid.sourceMatch }
          })
          if (!recovered) return { degraded: true as const, items: [] }
          hits = recovered.items
          fallback = hits.length ? 'hits' : 'empty'
          sourceMatch = !hits.length && recovered.sourceMatch
        } catch (error) {
          input.signal?.throwIfAborted()
          fallback = error instanceof HindsightError && error.code === 'timeout' ? 'timeout' : 'failed'
        }
      }
      if (
        !(await stillCurrent(
          configuration,
          hits.map((item) => item.id),
        )) || expiredDuringRead(configuration,readAt)
      )
        return { degraded: true as const, items: [] }
      input.signal?.throwIfAborted()
      const items = mergeRecalledMemories([rankMemoryCandidates(text, hits).items])
        .slice(0, max)
        .map((memory) => ({
          id: PROJECT_MEMORY_IDENTITY_PREFIX + memory.id,
          kind: memory.type === 'observation' ? 'observation' : 'fact',
          text: redactSensitiveText(memory.text).value,
          ...(memory.occurredAt ? { date: memory.occurredAt.slice(0, 10) } : {}),
        }))
      const key = scopeKey(configuration)
      searches.delete(key)
      if (searches.size >= 64) searches.delete(searches.keys().next().value!)
      searches.set(key, {
        primary,
        fallback,
        elapsedMs: Math.round(performance.now() - started),
        returned: items.length,
        ...(withheld ? {withheld} : {}),
        ...(sourceMatch && { sourceMatch: true }),
      })
      return {
        items,
        primary,
        fallback,
        ...(result.degraded || fallback === 'failed' || fallback === 'timeout' ? { degraded: true } : {}),
      }
    },
  }
}
export type ProjectMemoryRecallService = ReturnType<typeof createProjectMemoryRecall>
