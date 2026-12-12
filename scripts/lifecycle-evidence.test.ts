// @vitest-environment node
import { expect, it } from 'vitest'
import { loadArchive, summarizeLifecycle } from './lifecycle-evidence.mjs'

it('keeps all failures and separates targeted repeats from the paired matrix', () => {
  const repeated = summarizeLifecycle(loadArchive()).repeatRecall
  expect(repeated.measured['coding-lexical']).toMatchObject({ count: 36, p95Ms: 42.8 })
  expect(repeated.memory.discussion.original.hits).toBe(28)
  const { trials, deliveries, controls, queue, workers, standby, memory, agreements, handoff } =
    summarizeLifecycle(loadArchive())
  expect(trials['initial:v2']).toMatchObject({ total: 8, passed: 2 })
  expect(trials['initial:opencode'].passed).toBe(5)
  expect(trials['feedback:v3']).toMatchObject({ total: 8, passed: 8 })
  expect(trials['feedback:opencode']).toMatchObject({ passed: 5, repaired: 1 })
  expect(trials['binding:v2']).toMatchObject({ total: 8, passed: 8, repaired: 1 })
  expect(trials['repeat:v2']).toMatchObject({ total: 4, passed: 4 })
  expect(deliveries.map((row) => [row.calls, row.cases, row.repairs])).toEqual([
    [36, 17, 1],
    [39, 17, 0],
  ])
  expect(controls.map((row) => [row.detected, row.total])).toEqual([
    [4, 5],
    [5, 5],
  ])
  expect(queue.queued).toBe(10000)
  expect(workers.jobs).toBe(14)
  expect(standby.map((row) => [row.hits, row.requested])).toEqual([
    [8, 15],
    [14, 15],
  ])
  expect(memory.long.lexical.hits).toBe(30)
  expect(memory['held-discussion'].original.mrr).toBe(0.6792)
  expect(memory['held-coding'].lexical.mrr).toBe(0.6613)
  expect(agreements.final).toMatchObject({ passed: 16, total: 16 })
  expect(handoff.sizes).toEqual([5733, 6262])
})

it('rejects missing, duplicate, relabeled or incomparable trials, including an altered baseline', () => {
  const data = loadArchive()
  const first = data.trials[0]
  for (const trials of [
    data.trials.slice(1),
    [...data.trials, first],
    [{ ...first, task: 'filter' }, ...data.trials.slice(1)],
    [{ ...first, baseline: '0'.repeat(64) }, ...data.trials.slice(1)],
  ]) {
    expect(() => summarizeLifecycle({ ...data, trials })).toThrow()
  }
})

it('rejects a green label without a passing judgment and does not impute missing meter data', () => {
  const data = loadArchive()
  data.trials[0].reported--
  expect(summarizeLifecycle(data).trials['initial:v2'].input).toBeNull()
  data.trials[0].ok = true
  expect(() => summarizeLifecycle(data)).toThrow()
})

it('checks recall denominators, agreement phases, ledger reconciliation, case signals and pool misses', () => {
  for (const mutate of [
    (d: ReturnType<typeof loadArchive>) => d.conditions.callLimit++,
    (d: ReturnType<typeof loadArchive>) => d.conditions.tasks.transport.controls.splice(1, 1),
    (d: ReturnType<typeof loadArchive>) => d.memory.ranks.coding['decision-0'].pop(),
    (d: ReturnType<typeof loadArchive>) => d.memory.agreements.pop(),
    (d: ReturnType<typeof loadArchive>) => (d.repeat.digest = 'bad'),
    (d: ReturnType<typeof loadArchive>) => d.repeat.samples.pop(),
    (d: ReturnType<typeof loadArchive>) => d.deliveries[0].ledger.cpuUsec++,
    (d: ReturnType<typeof loadArchive>) => d.deliveries[1].runs[0].cases.pop(),
    (d: ReturnType<typeof loadArchive>) => d.benchmarks.controls[0].mutations[4].signals.push('LABEL.1'),
    (d: ReturnType<typeof loadArchive>) => d.benchmarks.sandbox[0].observations.pop(),
    (d: ReturnType<typeof loadArchive>) => d.benchmarks.workers.claims[1]++,
    (d: ReturnType<typeof loadArchive>) => (d.handoff.after.designBytes = 24001),
  ]) {
    const data = loadArchive()
    mutate(data)
    expect(() => summarizeLifecycle(data)).toThrow()
  }
})

it('rescores every simulated PR finding with strict conflict and missing-test checks', () => {
  const data = loadArchive()
  const result = summarizeLifecycle(data).reviews
  expect([result.linked.passed, result.citations.passed, result.body.passed, result.typed.passed]).toEqual([5, 2, 5, 6])
  const conflict = data.reviews.at(-1).results[2]
  for (const item of conflict.findings) item.sources = item.sources.filter((ref: string) => ref !== 'design-v3')
  expect(() => summarizeLifecycle(data)).toThrow()
})

it('keeps all six #316 holdout runs separate and pins the same public tree and judge', () => {
  const data = loadArchive()
  const { holdout } = summarizeLifecycle(data)
  expect(Object.keys(holdout).sort()).toEqual(['holdout:opencode', 'holdout:v2', 'holdout:v3'])
  for (const arm of Object.values(holdout)) expect(arm.total).toBe(2)
  type Archive = ReturnType<typeof loadArchive>
  for (const change of [
    (copy: Archive) => copy.holdout.trials.pop(),
    (copy: Archive) => {
      copy.holdout.task.baseline = 'f'.repeat(64)
    },
    (copy: Archive) => {
      copy.holdout.task.controls.splice(1, 1)
    },
    (copy: Archive) => {
      copy.holdout.trials[0].task = 'transport'
    },
    (copy: Archive) => {
      copy.holdout.trials[0].cohort = 'feedback'
    },
  ]) {
    const copy = structuredClone(data)
    change(copy)
    expect(() => summarizeLifecycle(copy)).toThrow()
  }
})

it('does not count V3 discovery diagnostics as holdout trials or as fully metered calls', () => {
  const archive = loadArchive()
  const report = summarizeLifecycle(archive)
  expect(report.holdout['holdout:v3']).toMatchObject({ total: 2, passed: 0 })
  expect(report.discovery['diagnostic:v3']).toMatchObject({ total: 1, calls: 13, reported: 12, input: null })
  expect(report.discovery['guidance:v3'].total).toBe(2)
  const view = archive.discovery[0].views[0]
  view.guided = true
  expect(() => summarizeLifecycle(archive)).toThrow()
})

it('reconciles every projected request with dispatched bytes without changing first-attempt results', () => {
  const archive = loadArchive()
  const report = summarizeLifecycle(archive)
  expect(report.discovery['dispatch:v3']).toMatchObject({ total: 2 })
  expect(report.holdout['holdout:v3']).toMatchObject({ total: 2, passed: 0 })
  for (const change of ['drop', 'size', 'revision', 'projection']) {
    const copy = structuredClone(archive)
    const row = copy.discovery.at(-1)
    if (change === 'drop') row.preflight.pop()
    if (change === 'size') row.preflight[0].measured++
    if (change === 'revision') row.revision = 'ae9061bd'
    if (change === 'projection') row.preflight[0].fullTools = row.preflight[0].measured - 1
    expect(() => summarizeLifecycle(copy)).toThrow()
  }
})

it('keeps the two search probes separate and rejects inflated or incomplete file counts', () => {
  const archive = loadArchive()
  const { discovery } = summarizeLifecycle(archive)
  expect(discovery['before-scope:v3']).toMatchObject({ total: 1, passed: 0 })
  expect(discovery['after-scope:v3'].total).toBe(1)
  const before = archive.discovery.at(-2)
  expect(before.searches[0]).toMatchObject({ patterns: 10, empty: 7, emptyTestNames: 7, matched: 3 })
  before.searches[0].matched++
  expect(() => summarizeLifecycle(archive)).toThrow()
})
