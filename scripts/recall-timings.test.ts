// @vitest-environment node
import { expect, it } from 'vitest'
import { timingPlan, timingSummary } from './recall-timings.mjs'

it('rotates first access between the baseline, focused query and both local rerankers', () => {
  const rows = timingPlan(true)
  expect(rows).toHaveLength(36 * 3 * 4)
  for (const mode of ['discussion', 'coding', 'long']) {
    const first = rows.filter((row) => row.mode === mode && row.position === 0)
    for (const arm of ['original', 'focus', 'lexical', 'apple']) {
      expect(first.filter((row) => row.arm === arm)).toHaveLength(9)
    }
  }
  expect(timingPlan(false)).toHaveLength(36 * 3 * 3)
})

it('keeps fallback latency, uses nearest ranks and rejects an omitted or mislabeled sample', () => {
  const rows = timingPlan(true).map((row) => ({
    ...row,
    ms: Number(row.id.split('-')[1]) + 1,
    status:
      row.arm === 'original'
        ? 'baseline'
        : row.arm === 'focus'
          ? 'rerank_skipped'
          : row.id === 'decision-35'
            ? 'rerank_timeout'
            : 'reranked',
  }))
  const result = timingSummary(rows, true)
  expect(result['coding-apple']).toMatchObject({
    count: 36,
    p50Ms: 18,
    p95Ms: 35,
    maxMs: 36,
    outcomes: { reranked: 35, rerank_timeout: 1 },
  })
  expect(() => timingSummary(rows.slice(1), true)).toThrow()
  expect(() => timingSummary([rows[1], ...rows.slice(1)], true)).toThrow()
  expect(() => timingSummary([{ ...rows[0], ms: NaN }, ...rows.slice(1)], true)).toThrow()
})
