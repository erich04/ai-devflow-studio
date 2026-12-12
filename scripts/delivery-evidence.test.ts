// @vitest-environment node
import { expect, it } from 'vitest'
import { loadSamples, summarize } from './delivery-evidence.mjs'

it('recomputes whole-task usage, including the pairs without cache telemetry', () => {
  const { handoff, settings, memory, harness, summary } = summarize(loadSamples())
  expect(handoff.raw).toMatchObject({ passed: 4, input: 295254, output: 3494, cachePairs: 3 })
  expect(handoff.collapse).toMatchObject({ passed: 4, input: 106717, output: 2142, cachePairs: 3 })
  expect(handoff.inputChangePct).toBe(-63.9)
  expect(handoff.elapsedChangePct).toBe(-13.8)
  expect([memory.brief.passed, memory.search.passed]).toEqual([2, 6])
  expect([memory.brief.medianInput, memory.search.medianInput]).toEqual([12188.5, 14929.5])
  expect(settings).toMatchObject({ positives: 10, delivered: 10, negatives: 10, attempted: 1, abstained: 9 })
  expect(harness.color).toMatchObject({ passed: 3, cases: 3, sameResult: true })
  expect(harness.errors).toMatchObject({ passed: 3, cases: 5, sameResult: true })
  expect(summary.first.summary.passed).toBe(0)
  expect(summary.brief.collapse.passed).toBe(7)
  expect(summary.repeat.collapse.passed).toBe(4)
  expect(summary.stress.summary).toMatchObject({ passed: 4, fallbacks: 4 })
})

it('keeps failures in the denominator and reports incomplete token totals as unavailable', () => {
  const samples = loadSamples()
  const row = samples.continuity.find((item: { arm: string }) => item.arm === 'collapse')!
  row.outcome = 'paused'
  row.reported = '0'
  row.inputTokens = ''
  const { handoff } = summarize(samples)
  expect(handoff.collapse).toMatchObject({ passed: 3, total: 4, input: null, cachePairs: 3 })
  expect(handoff.inputChangePct).toBeNull()
})

it('rejects duplicate or missing arms even if row counts match', () => {
  const samples = loadSamples()
  samples.continuity[1] = samples.continuity[0]
  expect(() => summarize(samples)).toThrow(/continuity/)
  samples.continuity.splice(0, 2)
  expect(() => summarize(samples)).toThrow(/continuity/)
})

it('requires a common task and plan, and reports a changed result separately', () => {
  const samples = loadSamples()
  const row = samples['harness-current'][0]
  row.candidateDigest = 'a'.repeat(64)
  expect(summarize(samples).harness.color.sameResult).toBe(false)
  row.planDigest = 'b'.repeat(64)
  expect(() => summarize(samples)).toThrow(/planDigest/)
})

it('rejects unmeasured, malformed or negative totals when usage claims full coverage', () => {
  const samples = loadSamples()
  for (const invalid of ['', '-4', '3.9', '1e3', '9007199254740992']) {
    samples.continuity[0].inputTokens = invalid
    expect(() => summarize(samples)).toThrow(/inputTokens/)
  }
})

it('excludes an entire pair from the cache denominator when only one arm reports cache usage', () => {
  const samples = loadSamples()
  const row = samples.continuity.find((item: { pair: string, arm: string }) => item.pair === '2' && item.arm === 'raw')!
  row.cacheReports = ''
  row.cacheReadTokens = ''
  const { handoff } = summarize(samples)
  expect(handoff.raw.cachePairs).toBe(2)
  expect(handoff.collapse.cachePairs).toBe(2)
  expect(handoff.inputChangePct).toBe(-63.9)
})

it('prints parseable offline JSON without mixing distinct summary experiments', async () => {
  const { execFileSync } = await import('node:child_process')
  const result = execFileSync(process.execPath, ['scripts/delivery-evidence.mjs', '--json'], {
    encoding: 'utf8', env: {}, timeout: 10_000,
  })
  const report = JSON.parse(result)
  expect(Object.keys(report.summary['brief-wide'])).toEqual(['summary'])
  expect(report.summary.repeat.raw.total).toBe(4)
  expect(report.summary.first.summary.fallbacks).toBeNull()
  expect(report).toEqual(summarize(loadSamples()))
})
