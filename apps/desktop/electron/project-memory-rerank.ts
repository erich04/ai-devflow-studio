import { rankMemoryByRelevance, redactSensitiveText, type ProjectMemoryRecallStats } from '@ai-devflow/shared'
import { createRerankAdmission, type Outcome } from './memory-rerank-admission'
import type { HindsightMemory } from './hindsight-client'

export type SimilarityBatch = { query: string; texts: string[] }
/** Only text crosses the boundary. The helper cannot add, edit or suppress any fact. */
export type MemoryReranker = (input: readonly SimilarityBatch[], signal: AbortSignal) => Promise<number[][] | null>
export type RerankStrategy = 'lexical' | MemoryReranker
type Status = NonNullable<ProjectMemoryRecallStats['rerankStatus']>
type Lane = { query: string; items: readonly HindsightMemory[]; protected: boolean }
const K = 16
export const RECALL_DEADLINE_MS = 5000
const RERANK_DEADLINE_MS = 350
// Each live helper has its own admission state. Keep only counts and timestamps.
const circuits = new WeakMap<MemoryReranker, ReturnType<typeof createRerankAdmission>>()
function takePermit(provider: MemoryReranker) {
  const take = circuits.get(provider) ?? createRerankAdmission()
  circuits.set(provider, take)
  return take()
}
type Admission = Pick<ProjectMemoryRecallStats, 'rerankBypass' | 'rerankRetryMs' | 'rerankProbe'>

function clip(text: string, limit: number) {
  const bytes = new Uint8Array(limit)
  const result = new TextEncoder().encodeInto(redactSensitiveText(text).value, bytes)
  return new TextDecoder().decode(bytes.subarray(0, result.written)).trim()
}

function focus(query: string) {
  if (Buffer.byteLength(query) <= 384) return clip(query, 384)
  // A long coding brief often puts the actual question after the file list.
  const question = query
    .split(/[\n。！!]/u)
    .map((line) => line.trim())
    .find((line) => /[?？]/u.test(line))
  return clip(question ?? query, 384)
}

/** Prefer a new relevant sentence over another quotation of one already covered in a narrow brief.
 * Require an exact sentence match, including numbers, negation and identifiers. Never merge identities. */
function orderDistinct(head: { index: number; item: HindsightMemory; score: number }[], batch: SimilarityBatch) {
  const seen = new Set<string>()
  const fresh: HindsightMemory[] = [],
    repeated: HindsightMemory[] = []
  for (const row of head) {
    const text = batch.texts[row.index]!
    const sentences = text
      .split(/(?:[。！？!?]|\.(?=\s|$)|\n)/u)
      .map((s) => s.trim())
      .filter((s) => s.length >= 12)
    const relevant = rankMemoryByRelevance(sentences, batch.query, (s) => s).map((hit) => hit.item)
    if (relevant.length && relevant.every((sentence) => seen.has(sentence))) repeated.push(row.item)
    else {
      fresh.push(row.item)
      for (const sentence of relevant) seen.add(sentence)
    }
  }
  return [...fresh, ...repeated]
}

/** Blend the original rank with bounded BM25 and local sentence similarity. The complete tail survives. */
function reorder(items: readonly HindsightMemory[], batch: SimilarityBatch, scores: number[]) {
  if (
    !Array.isArray(scores) ||
    scores.length !== batch.texts.length ||
    scores.some((s) => !Number.isFinite(s) || s < -1 || s > 1)
  )
    throw new Error('Bad similarity vector')
  // Repeating the question is not evidence of an answer.
  const asks = /[?？]$/u.test(batch.query)
  const ranked = rankMemoryByRelevance(
    batch.texts.map((text, index) => ({
      text: asks ? text.replace(batch.query, '') : text,
      index,
    })),
    batch.query,
    (i) => i.text,
  )
  const lexical = new Map(ranked.map((hit) => [hit.item.index, hit.score / Math.max(1, ranked[0]!.score)]))
  // Sentence similarity has a different baseline in each installed language model.
  const median = [...scores].sort((a, b) => a - b)[Math.floor(scores.length / 2)]!
  const spread = Math.max(0.08, Math.max(...scores) - median)
  const head = batch.texts.map((_, i) => ({
    index: i,
    item: items[i]!,
    score:
      0.44 / Math.sqrt(1 + 0.4 * i) + 0.32 * (lexical.get(i) ?? 0) + 0.24 * Math.max(0, (scores[i]! - median) / spread),
  }))
  return [
    ...orderDistinct(
      head.sort((a, b) => b.score - a.score),
      batch,
    ),
    ...items.slice(head.length),
  ]
}

export async function rerankMemoryLanes(
  lanes: readonly Lane[],
  provider: RerankStrategy | undefined,
  started: number,
  signal?: AbortSignal,
) {
  const start = performance.now()
  const original = lanes.map((lane) => lane.items)
  const selected: number[] = []
  const batches: SimilarityBatch[] = []
  let candidates = 0
  let method: NonNullable<ProjectMemoryRecallStats['rerankMethod']> = !provider
    ? 'none'
    : provider === 'lexical'
      ? 'lexical'
      : 'similarity'
  const admission: Admission = {}
  const result = (rerankStatus: Status, lists = original, extra: Admission = {}) => ({
    lists,
    stats: {
      ...admission,
      ...extra,
      rerankStatus,
      rerankMethod: method,
      rerankCandidates: candidates,
      rerankMs: Math.round(performance.now() - start),
    },
  })
  signal?.throwIfAborted()
  if (!provider) return result('rerank_skipped')
  lanes.forEach((lane, i) => {
    if (lane.protected || lane.items.length < 2) return
    selected.push(i)
    batches.push({ query: focus(lane.query), texts: [] })
  })
  // Share one Top-K allowance across intents. Never let a four-part task multiply model input.
  for (let rank = 0; rank < K && candidates < K; rank++) {
    for (const [batchIndex, laneIndex] of selected.entries()) {
      const item = lanes[laneIndex]!.items[rank]
      if (item && candidates < K) {
        batches[batchIndex]!.texts.push(clip(item.text, 512))
        candidates++
      }
    }
  }
  const remaining = Math.floor(RECALL_DEADLINE_MS - (performance.now() - started)) - 25
  if (!batches.length) return result('rerank_skipped')
  if (remaining < 30) return result('rerank_skipped', original, { rerankBypass: 'deadline' })
  let permit = provider === 'lexical' ? undefined : takePermit(provider)
  if (permit && !permit.allowed) {
    if (permit.reason === 'busy') return result('rerank_skipped', original, { rerankBypass: 'busy' })
    // A timeout itself returns the first pass. For subsequent calls in
    // cooldown the independent lexical scorer still has a fresh latency budget.
    admission.rerankBypass = 'cooldown'
    admission.rerankRetryMs = permit.retryMs
    permit = undefined
    method = 'lexical'
    provider = 'lexical'
  }
  if (permit?.probe) admission.rerankProbe = true
  let outcome: Outcome = 'fault'
  const controller = new AbortController()
  const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    const bound = Math.min(remaining, RERANK_DEADLINE_MS)
    const until = performance.now() + bound
    // A provider that ignores the signal still cannot hold the request open.
    const deadline = new Promise<never>((_, reject) => {
      onAbort = () => reject(combined.reason)
      combined.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => controller.abort(), bound)
    })
    const scores =
      provider === 'lexical'
        ? batches.map((b) => b.texts.map(() => 0))
        : await Promise.race([deadline, provider(batches, combined)])
    signal?.throwIfAborted()
    if (controller.signal.aborted || performance.now() >= until) return result('rerank_timeout')
    if (scores === null) {
      // Native helpers also return null when an input language has no embedding.
      outcome = 'cancel'
      return result('rerank_skipped', original, { rerankBypass: 'unavailable' })
    }
    if (!Array.isArray(scores) || scores.length !== batches.length) return result('rerank_failed')
    const lists = original.slice()
    selected.forEach((index, i) => {
      lists[index] = reorder(original[index]!, batches[i]!, scores[i]!)
    })
    if (performance.now() >= until) return result('rerank_timeout')
    outcome = 'ok'
    return result('reranked', lists)
  } catch {
    signal?.throwIfAborted()
    return result(controller.signal.aborted ? 'rerank_timeout' : 'rerank_failed')
  } finally {
    permit?.finish(signal?.aborted ? 'cancel' : outcome)
    if (timer) clearTimeout(timer)
    if (onAbort) combined.removeEventListener('abort', onAbort)
  }
}
