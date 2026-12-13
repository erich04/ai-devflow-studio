import { strict as assert } from 'node:assert'

// Same question at a time. Rotate the cold slot to avoid giving one arm every cache hit.
export function timingPlan(apple) {
  const arms = ['original', 'focus', 'lexical', ...(apple ? ['apple'] : [])]
  const rows = []
  for (let i = 0; i < 36; i++) {
    for (const [offset, mode] of ['discussion', 'coding', 'long'].entries()) {
      for (const position of arms.keys()) {
        const arm = arms[(i + position + offset) % arms.length]
        assert(arm)
        rows.push({ id: 'decision-' + i, mode, position, arm })
      }
    }
  }
  return rows
}

export function timingSummary(rows, apple) {
  const plan = timingPlan(apple)
  assert.equal(rows.length, plan.length)
  const groups = new Map()
  for (const [i, { id, mode, position, arm, ms, status }] of rows.entries()) {
    assert.deepEqual({ id, mode, position, arm }, plan[i])
    assert(Number.isFinite(ms) && ms >= 0)
    if (arm === 'original') assert.equal(status, 'baseline')
    else if (arm === 'focus') assert.equal(status, 'rerank_skipped')
    else assert(['reranked', 'rerank_skipped', 'rerank_timeout', 'rerank_failed'].includes(status))
    const name = mode + '-' + arm
    if (!groups.has(name)) groups.set(name, { times: [], outcomes: {} })
    const { times, outcomes } = groups.get(name)
    times.push(ms)
    outcomes[status] = (outcomes[status] ?? 0) + 1
  }
  return Object.fromEntries(
    [...groups].map(([label, { times, outcomes }]) => {
      times.sort((a, b) => a - b)
      const q = (p) => times[Math.ceil(p * times.length) - 1]
      return [label, { count: times.length, p50Ms: q(0.5), p95Ms: q(0.95), maxMs: q(1), outcomes }]
    }),
  )
}
