// Run explicitly with the repository's offline Hindsight image. No existing bank is touched.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import {
  CONVERSATION_MEMORY_RECALL_BUDGET,
  CODING_MEMORY_RECALL_BUDGET,
  selectMemoryWithinBudget,
  splitRecallIntents,
} from '../packages/shared/src/index.ts'
import { createHindsightClient, type HindsightMemory } from '../apps/desktop/electron/hindsight-client.ts'
import {
  planMemoryRecall,
  prepareMemoryLane,
  fuseRecalledMemories,
  projectMemoryStatement,
} from '../apps/desktop/electron/project-memory-recall.ts'
import { rerankMemoryLanes } from '../apps/desktop/electron/project-memory-rerank.ts'
import { withRecallBank } from './disposable-hindsight.mts'

type Example = {
  topic: string
  one: string
  two: string
  simple: string
  three: string
  recorded: string[]
  recordedSimple: string[]
  target: string
}
const input = await readFile(
  new URL('../docs/validation/2026-12-14-nested-recall/impact-input.json', import.meta.url),
)
const { records, rows } = JSON.parse(input.toString('utf8')) as {
  records: Record<string, string>
  rows: Example[]
}
const corpus = Object.entries(records).map(([document_id, content]) => ({ document_id, content }))
const at = new Date('2026-12-14T12:00:00Z')
const budgets = { discussion: CONVERSATION_MEMORY_RECALL_BUDGET, coding: CODING_MEMORY_RECALL_BUDGET }
const cases = rows.flatMap(({ topic, one, two, simple, three, recorded, recordedSimple, target }) =>
  [true, false].map((nested) => {
    const expected = [one, nested ? two : simple, three]
    const query = expected.join('。') + '。'
    const current = splitRecallIntents(query)
    assert.deepEqual(current, expected)
    assert.ok(records[target])
    return { topic, query, target, nested, previous: nested ? recorded : recordedSimple, current }
  }),
)

// Do not spin up a container just to check the examples.
if (process.argv[2] === '--cases-only') {
  console.log('Checked', cases.length, 'query splits without an index.')
} else if (process.argv[2] === '--local-index') {
  await measure()
} else {
  throw Error('Choose --cases-only or --local-index for a disposable bank.')
}

async function measure() {
  await withRecallBank(corpus, async ({ endpoint, id, count, imageId }) => {
    const client = createHindsightClient({ endpoint, timeoutMs: 20_000 })
    const results = []
    const unranked = []
    // Use each exact index response for both plans, including their common whole-request lookup.
    const hits = new Map<string, HindsightMemory[]>()
    for (const { topic, query, target, nested, previous, current } of cases) {
      for (const [context, budget] of Object.entries(budgets)) {
        const compare = async (clauses: string[], mode: 'lexical' | undefined) => {
          const plan = planMemoryRecall(query, clauses, budget)
          assert.equal(plan.length, 4)
          const ranked = []
          for (const ask of plan) {
            const key = JSON.stringify(ask)
            let values = hits.get(key)
            if (!values) {
              values = await client.recallMemories(id, ask)
              assert.ok(values.length && values.every((v) => v.documentId && Object.hasOwn(records, v.documentId)))
              hits.set(key, values)
            }
            ranked.push(prepareMemoryLane(ask.query, values, !ranked.length && plan.length > 1, at.getTime()))
          }
          // Reuse cached results. Measure ranking quality without network timing.
          const { lists, stats } = await rerankMemoryLanes(ranked, mode, performance.now())
          assert.equal(stats.rerankStatus, mode ? 'reranked' : 'rerank_skipped')
          const { memories, conflictingIds } = fuseRecalledMemories(lists)
          assert.equal(conflictingIds, 0)
          const kept = selectMemoryWithinBudget(memories, (m) => projectMemoryStatement(m, at), budget)
          return {
            rerankedCandidates: stats.rerankCandidates,
            tokenLimit: plan.reduce((n, q) => n + q.maxTokens, 0),
            rank: kept.findIndex((v) => v.documentId === target) + 1,
            kept: kept.map((v) => v.documentId),
          }
        }
        const record = async (mode?: 'lexical') => {
          const before = await compare(previous, mode)
          const after = await compare(current, mode)
          assert.equal(before.tokenLimit, after.tokenLimit)
          if (!nested) assert.deepEqual(before, after)
          return { topic, nested, target, context, before, after }
        }
        results.push(await record('lexical'))
        unranked.push(await record())
      }
    }
    console.log(
      JSON.stringify(
        {
          imageId,
          count,
          synthetic: true,
          uniqueRequests: hits.size,
          budgets,
          inputSha256: createHash('sha256').update(input).digest('hex'),
          localReranker: 'lexical',
          results,
          withoutLocalRerank: unranked,
        },
        null,
        2,
      ),
    )
  })
}
