// Paired offline scoring for the synthetic validation bank. No second fetch per
// policy. A small projection changes the output budget, not the candidate pool.
import { CODING_MEMORY_RECALL_BUDGET, CONVERSATION_MEMORY_RECALL_BUDGET, selectMemoryWithinBudget, type MemoryRecallBudget } from '../packages/shared/src/index.ts'
import type { HindsightMemory } from '../apps/desktop/electron/hindsight-client.js'
import { mergeRecalledMemories, planMemoryRecall, rankMemoryCandidates, preferObservationsFor, projectMemoryStatement } from '../apps/desktop/electron/project-memory-recall.js'

type Suite = ReadonlyArray<{ query: string; expect: Array<string | RegExp> }>
type Plan = ReturnType<typeof planMemoryRecall>
type Pair = { i: number; plan: Plan; lanes: HindsightMemory[][] }

function pairOf(suite: Suite, i: number) {
  return [suite[i]!, suite[(i + 7) % suite.length]!]
}
function planPair(suite: Suite, i: number) {
  const intents = pairOf(suite, i).map(item => item.query)
  return planMemoryRecall(intents.join('\n'), intents, CODING_MEMORY_RECALL_BUDGET)
}

export async function captureFusionPairs(suite: Suite, fetch: (ask: Plan[number]) => Promise<HindsightMemory[]>) {
  const pairs: Pair[] = []
  for (let i = 0; i < suite.length; i++) {
    const plan = planPair(suite, i)
    pairs.push({ i, plan, lanes: await Promise.all(plan.map(ask => fetch(ask))) })
  }
  return pairs
}

// Frozen reference: keep rank one in lane order, then sort by RRF with
// k=60. Round-robin ignores score at every depth. Delegate duplicate and
// conflicting-ID handling to the same single-list filter as production.
function reference(lanes: readonly (readonly HindsightMemory[])[], rotation: boolean) {
  const scores = new Map<string, number>()
  const rows = lanes.flatMap((items, lane) => {
    const voted = new Set<string>()
    return items.map((item, rank) => {
      if (!voted.has(item.id)) scores.set(item.id, (scores.get(item.id) ?? 0) + 1 / (61 + rank))
      voted.add(item.id)
      return { item, rank, lane }
    })
  })
  const ordered = rows.sort((a, b) => rotation || !a.rank || !b.rank
    ? a.rank - b.rank || a.lane - b.lane
    : scores.get(b.item.id)! - scores.get(a.item.id)! || a.rank - b.rank || a.lane - b.lane)
  return mergeRecalledMemories([ordered.map(row => row.item)])
}

function covers(items: readonly HindsightMemory[], terms: Suite[number]['expect'], now: Date, budget: MemoryRecallBudget) {
  const selected = selectMemoryWithinBudget(items.map(item => projectMemoryStatement(item, now)), text => text, budget)
  return terms.every(term => selected.some(text => typeof term === 'string' ? text.includes(term) : term.test(text)))
}

// One observation-preferred and one mixed recall per question. Evaluate the
// chosen route by reusing one of those candidate sets, not another fetch.
export async function measureSourceSelection(suite: Suite, fetch: (ask: Plan[number]) => Promise<HindsightMemory[]>, now = new Date()) {
  const score = () => ({ observations: 0, mixed: 0, selected: 0 })
  const result = { questions: suite.length, mixedSelected: [] as number[], coding: score(), small: score() }
  for (const [i, { query, expect }] of suite.entries()) {
    const [ask] = planMemoryRecall(query, [], CODING_MEMORY_RECALL_BUDGET)
    if (!ask) throw new Error('Empty recall probe')
    const [observations, mixed] = await Promise.all([true, false].map(async preferObservations =>
      mergeRecalledMemories([rankMemoryCandidates(query, await fetch({ ...ask, preferObservations }), now.valueOf()).items])))
    const first = preferObservationsFor(query)
    if (!first) result.mixedSelected.push(i)
    for (const [key, budget] of [['coding', CODING_MEMORY_RECALL_BUDGET], ['small', CONVERSATION_MEMORY_RECALL_BUDGET]] as const) {
      const a = covers(observations!, expect, now, budget)
      const b = covers(mixed!, expect, now, budget)
      if (a) result[key].observations++
      if (b) result[key].mixed++
      if (first ? a : b) result[key].selected++
    }
  }
  return result
}

export function measureFusionPairs(suite: Suite, pairs: Pair[], now = new Date()) {
  if (!suite.length || pairs.length !== suite.length) throw new Error('Expected a complete set of recall pairs')
  const rows = pairs.map(({ i, plan, lanes }, index) => {
    const expected = planPair(suite, i)
    if (index !== i || plan.length !== 3 || lanes.length !== plan.length || expected.length !== plan.length ||
        plan.some((p, j) => p.query !== expected[j]!.query || p.maxTokens !== expected[j]!.maxTokens || p.preferObservations !== expected[j]!.preferObservations))
      throw new Error('Recall candidates do not match the paired queries')
    const revised = lanes.map((lane, j) => rankMemoryCandidates(plan[j]!.query, lane, now.valueOf()).items)
    return {
      terms: pairOf(suite, i).flatMap(item => item.expect),
      primary: mergeRecalledMemories([revised[0]!]),
      rrf60: reference(revised, false),
      rotation: reference(revised, true),
      ranked: mergeRecalledMemories(revised),
    }
  })
  function project(budget: MemoryRecallBudget) {
    const score = { primary: 0, rrf60: 0, rotation: 0, ranked: 0, gained: [] as number[], lost: [] as number[] }
    for (const [i, row] of rows.entries()) {
      function complete(items: HindsightMemory[]) {
        return covers(items, row.terms, now, budget)
      }
      const old = complete(row.rrf60)
      const next = complete(row.ranked)
      if (complete(row.primary)) score.primary++
      if (complete(row.rotation)) score.rotation++
      if (old) score.rrf60++
      if (next) score.ranked++
      if (old !== next) (next ? score.gained : score.lost).push(i)
    }
    return score
  }
  return { pairs: rows.length, coding: project(CODING_MEMORY_RECALL_BUDGET), small: project(CONVERSATION_MEMORY_RECALL_BUDGET) }
}
