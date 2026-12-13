import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { createHindsightClient, type HindsightMemory } from '../apps/desktop/electron/hindsight-client.ts'
import { macMemoryReranker } from '../apps/desktop/electron/native-memory-rerank.ts'
import {
  createProjectMemoryRecall,
  planMemoryRecall,
  rankMemoryCandidates,
  fuseRecalledMemories,
  projectMemoryStatement,
} from '../apps/desktop/electron/project-memory-recall.ts'
import { rerankMemoryLanes, type RerankStrategy } from '../apps/desktop/electron/project-memory-rerank.ts'
import {
  CODING_MEMORY_RECALL_BUDGET,
  CONVERSATION_MEMORY_RECALL_BUDGET,
  selectMemoryWithinBudget,
  type ProjectMemoryConfiguration,
  type ProjectMemoryDocument,
} from '../packages/shared/src/index.ts'
import { timingPlan, timingSummary } from './recall-timings.mjs'
import { withRecallBank } from './disposable-hindsight.mts'
import { recallCorpus, todoHoldout } from './project-memory-rerank-fixtures.ts'

const { questions, records } = recallCorpus()
const held = todoHoldout()
const corpus = [...records, ...held.records]
const digest = createHash('sha256')
  .update(JSON.stringify([corpus, questions, held.questions]))
  .digest('hex')
const mac = macMemoryReranker(path.resolve(import.meta.dirname, '../apps/desktop/dist-electron'))
const arms: Record<string, RerankStrategy | undefined> = {
  focus: undefined,
  lexical: 'lexical',
  ...(mac ? { apple: mac } : {}),
}
const cases = [
  ...questions.flatMap((q) =>
    ['discussion', 'coding', 'long'].map((mode) => ({
      id: q.id,
      query: mode === 'long' ? q.long : q.question,
      mode,
      gold: [q.id],
    })),
  ),
  ...held.questions.flatMap((q) =>
    ['discussion', 'coding'].map((mode) => ({ ...q, query: q.question, mode: 'held-' + mode })),
  ),
]
type Treatment = { method?: string; bypass?: string; probe?: boolean }
type Row = Treatment & { mode: string; id: string; arm: string; rank: number; ms: number; status: string }
function metrics(rows: Row[]) {
  const ms = rows.map((r) => r.ms).sort((a, b) => a - b)
  const q = (p: number) => Number(ms[Math.ceil(p * ms.length) - 1]!.toFixed(1))
  return {
    count: rows.length,
    hits: rows.filter((r) => r.rank).length,
    mrr: Number((rows.reduce((sum, row) => sum + (row.rank ? 1 / row.rank : 0), 0) / rows.length).toFixed(4)),
    p50Ms: q(0.5),
    p95Ms: q(0.95),
    maxMs: q(1),
    outcomes: Object.fromEntries(
      [...new Set(rows.map((r) => r.status))].map((s) => [s, rows.filter((r) => r.status === s).length]),
    ),
  }
}
await withRecallBank(corpus, async ({ endpoint, id, count, imageId }) => {
  const client = createHindsightClient({ endpoint })
  const projectId = 'fixture',
    userId = 'synthetic'
  const config: ProjectMemoryConfiguration = {
    projectId,
    ownerUserId: userId,
    enabled: true,
    endpoint,
    bankId: id,
    updatedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    providerId: 'none',
    encryptedApiKey: null,
  }
  // Chunk-mode fixtures are the complete set of approved source documents.
  // Bind only these exact texts; never treat an arbitrary remote hit as local.
  const manifest = new Map(corpus.map((row) => [row.document_id, row.content]))
  const store = {
    currentProjectMemorySources: async (
      project: string,
      bank: string,
      keys: readonly string[],
    ): Promise<ProjectMemoryDocument[]> => {
      if (project !== projectId || bank !== id) return []
      return keys.flatMap((documentId) => {
        const payload = manifest.get(documentId)
        if (!payload) return []
        const digest = createHash('sha256').update(payload).digest('hex')
        const at = config.createdAt
        return [
          {
            documentId,
            id: documentId,
            sourceId: documentId,
            payload,
            sourceKind: 'artifact' as const,
            tags: ['kind:design'],
            ownerUserId: userId,
            projectId,
            bankId: id,
            title: documentId,
            contentDigest: digest,
            context: 'Approved ranking fixture',
            occurredAt: at,
            updatedAt: at,
            createdAt: at,
            status: 'retained' as const,
            operationId: documentId,
            attempts: 1,
            notBefore: at,
            retainedAt: at,
          },
        ]
      })
    },
    getProjectMemoryConfiguration: async () => config,
    getDesktopPairingCredential: async () => null,
    resolveLocalProjectMemoryPrincipal: async () => ({
      status: 'resolved' as const,
      userId,
      basis: 'generated' as const,
    }),
  }
  const rows: Row[] = []
  // Independent forced outages for paired quality replay only. Live timing
  // uses the real helpers and no induced faults.
  const outageControl = process.argv.includes('--outage-control')
  for (const [i, c] of cases.entries()) {
    const budget = c.mode.endsWith('discussion') ? CONVERSATION_MEMORY_RECALL_BUDGET : CODING_MEMORY_RECALL_BUDGET
    if (c.mode === 'long') assert.equal(Buffer.byteLength(c.query), 1400)
    const plan = planMemoryRecall(c.query, [], budget)
    const saved = new Map<string, HindsightMemory[]>()
    const gold = new Set<string>()
    // A single real first pass, in parallel for multiple intents. All paired arms see exactly those same IDs.
    const start = performance.now()
    const times = await Promise.all(
      plan.map(async (ask) => {
        const items = await client.recallMemories(id, ask)
        const elapsed = performance.now() - start
        saved.set(ask.query, items)
        for (const item of items) if (c.gold.includes(item.documentId ?? '')) gold.add('pm-' + item.id)
        return elapsed
      }),
    )
    const { mode, id: caseId } = c
    const baseStart = performance.now()
    const first = rankMemoryCandidates(plan[0]!.query, saved.get(plan[0]!.query)!)
    const old = fuseRecalledMemories([first.items]).memories
    const selected = selectMemoryWithinBudget(old, (m) => projectMemoryStatement(m), budget)
    rows.push({
      mode,
      id: caseId,
      arm: 'original',
      rank: selected.findIndex((item) => gold.has('pm-' + item.id)) + 1,
      ms: times[0]! + performance.now() - baseStart,
      status: 'baseline',
    })
    const qualityArms = { ...arms }
    let forcedCalls = 0
    if (outageControl) {
      const fail = async () => {
        forcedCalls++
        throw Error('controlled helper fault')
      }
      const items: HindsightMemory[] = [
        { id: 'a', text: 'first', type: 'world' },
        { id: 'b', text: 'second', type: 'world' },
      ]
      for (let attempt = 0; attempt < 2; attempt++) {
        const before = await rerankMemoryLanes([{ query: 'second', protected: false, items }], fail, performance.now())
        assert.equal(before.stats.rerankStatus, 'rerank_failed')
        assert.equal(before.lists[0], items)
      }
      qualityArms.outage = fail
    }
    let lexicalIds: string[] | undefined
    for (const [arm, reranker] of Object.entries(qualityArms)) {
      const port = createProjectMemoryRecall({
        store,
        transportAvailable: true,
        ...(reranker ? { reranker } : {}),
        client: async () => ({
          ...client,
          recallMemories: async (bank, ask) => {
            assert.equal(bank, id)
            const result = saved.get(ask.query)
            assert.ok(result)
            return result
          },
        }),
      })
      const now = performance.now()
      const result = await port.recall({ projectId, userId, query: c.query, budget })
      assert.ok(result && !result.degraded)
      const list = selectMemoryWithinBudget(result.items, (item) => item.statement, budget)
      const elapsed = performance.now() - now
      const stats = port.lastRecall(config)!
      assert.equal(stats.failedQueries, 0)
      if (arm === 'lexical') lexicalIds = list.map((item) => item.id)
      if (arm === 'outage') {
        assert.equal(forcedCalls, 2)
        assert.deepEqual(
          list.map((item) => item.id),
          lexicalIds,
        )
        if (stats.rerankStatus === 'reranked') assert.equal(stats.rerankBypass, 'cooldown')
      }
      const rank = list.findIndex((item) => gold.has(item.id)) + 1
      rows.push({
        mode,
        id: caseId,
        arm,
        rank,
        ms: Math.max(...times) + elapsed,
        status: stats.rerankStatus!,
        method: stats.rerankMethod!,
        ...(stats.rerankBypass && { bypass: stats.rerankBypass }),
        ...(stats.rerankProbe && { probe: true }),
      })
    }
    if (i % 25 === 24) console.error('Measured', i + 1, 'of', cases.length)
  }
  const summary = Object.fromEntries(
    [...new Set(rows.map((r) => r.mode))].map((mode) => [
      mode,
      Object.fromEntries(
        ['original', ...Object.keys(arms), ...(outageControl ? ['outage'] : [])].map((arm) => [
          arm,
          metrics(rows.filter((row) => row.mode === mode && row.arm === arm)),
        ]),
      ),
    ]),
  )
  // Direct queries use the live transport. Rotate order independently of the paired quality replay.
  const ports = new Map(
    Object.entries(arms).map(([arm, reranker]) => [
      arm,
      createProjectMemoryRecall({
        store,
        transportAvailable: true,
        ...(reranker ? { reranker } : {}),
        client: async () => client,
      }),
    ]),
  )
  const samples = []
  for (const trial of timingPlan(Boolean(mac))) {
    const c = cases.find((item) => item.id === trial.id && item.mode === trial.mode)!
    const budget = c.mode === 'discussion' ? CONVERSATION_MEMORY_RECALL_BUDGET : CODING_MEMORY_RECALL_BUDGET
    const start = performance.now()
    let status = 'baseline'
    const treatment: Treatment = {}
    if (trial.arm === 'original') {
      // Reconstruct the old single-query path. "focus" is the current port with local reranking disabled.
      const ask = planMemoryRecall(c.query, [], budget)[0]!
      const items = await client.recallMemories(id, ask)
      const first = rankMemoryCandidates(ask.query, items)
      const old = fuseRecalledMemories([first.items]).memories
      selectMemoryWithinBudget(old, (item) => projectMemoryStatement(item), budget)
    } else {
      const port = ports.get(trial.arm)!
      const result = await port.recall({ projectId, userId, query: c.query, budget })
      assert.ok(result && !result.degraded)
      const stats = port.lastRecall(config)!
      assert.equal(stats.failedQueries, 0)
      status = stats.rerankStatus!
      treatment.method = stats.rerankMethod!
      if (stats.rerankBypass) treatment.bypass = stats.rerankBypass
      if (stats.rerankProbe) treatment.probe = true
    }
    samples.push({ ...trial, ...treatment, ms: Number((performance.now() - start).toFixed(1)), status })
  }
  const measured = timingSummary(samples, Boolean(mac))
  console.log(
    JSON.stringify({
      count,
      imageId,
      digest,
      measured,
      samples,
      pairedEstimates: summary,
      ranks: rows.map(({ ms, ...row }) => row),
    }),
  )
})
