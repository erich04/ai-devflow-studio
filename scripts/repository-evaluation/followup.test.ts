// @vitest-environment node
import { expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  sourceOnlyReplay,
  verifyLocalRepeat,
  verifyFollowup,
  verifyPublicControls,
  studioSummary,
} from './followup.mjs'
import { diagnosticSchedule } from './study.mjs'
const folder = 'docs/validation/2026-12-13-harness-experience/'
function json(name: string) {
  return JSON.parse(readFileSync(folder + name + '.json', 'utf8'))
}
function sample() {
  const plan = json('deepseek/plan')
  return {
    plan,
    observations: json('deepseek/holdout').rows,
    activity: json('deepseek/activity'),
    scoring: json('deepseek/scoring'),
  }
}
it('checks action windows, request counts and the local scoring correction against all sealed deliveries', () => {
  expect(verifyFollowup(sample())).toMatchObject({ requests: 445, repairs: 1, prReady: 1 })
  for (const corrupt of [
    (v: ReturnType<typeof sample>) => v.activity.rows.pop(),
    (v: ReturnType<typeof sample>) => v.activity.rows.reverse(),
    (v: ReturnType<typeof sample>) => v.activity.rows[0].transport.checked--,
    (v: ReturnType<typeof sample>) => (v.activity.rows[0].firstWrite.upperMs = 0),
    (v: ReturnType<typeof sample>) => (v.activity.rows[0].verification.repairs = 1),
    (v: ReturnType<typeof sample>) => (v.scoring.matchedDecisions[0].corrected = 'a'.repeat(64)),
    (v: ReturnType<typeof sample>) => (v.scoring.originalSuite = v.scoring.correctedSuite),
    (v: ReturnType<typeof sample>) => (v.observations[0].scopeId = v.observations[1].scopeId),
  ]) {
    const copy = sample()
    corrupt(copy)
    expect(() => verifyFollowup(copy)).toThrow()
  }
})

it('keeps reference/public compatibility separate from all candidate scores', () => {
  const rows = json('control-compatibility')
  const result = verifyPublicControls(process.cwd(), rows)
  expect(result.holdout).toEqual({ pass: 6, reference_failed: 4, inconclusive: 0 })
  expect(result.historical.inconclusive).toBeGreaterThan(0)
  const original = rows.rows[0].referenceSha
  rows.rows[0].referenceSha = rows.rows[1].referenceSha
  expect(() => verifyPublicControls(process.cwd(), rows)).toThrow()
  rows.rows[0].referenceSha = original
  rows.holdout.pass = 10
  expect(() => verifyPublicControls(process.cwd(), rows)).toThrow()
})

it('keeps authored checks, predeclared grading and the subsequent review separate', () => {
  const sample = json('studio/observations')
  const summary = studioSummary(sample)
  expect(summary).toMatchObject({ interrupted: 1, reviewedDelivery: true })
  const auto = sample.rows.findIndex((r: { label: string }) => r.label === 'liveIdStrictAuto')
  const fixed = sample.rows.findIndex((r: { label: string }) => r.label === 'liveIdStrictGiven')
  expect(sample.rows[auto].correctedTest).toBe(true)
  expect(sample.rows[fixed].technicalCompletion).toBe(true)
  expect(sample.rows[fixed].review.green).toBe(0)
  for (const corrupt of [
    (v: typeof sample) => v.rows.pop(),
    (v: typeof sample) => v.rows[auto].activity.transport.checked--,
    (v: typeof sample) => v.rows[auto].grade.checks.before.failedAssertions--,
    (v: typeof sample) => v.rows[auto].host.runs--,
    (v: typeof sample) => (v.rows[auto].originalMissingCall = false),
    (v: typeof sample) => (v.rows[auto].grade.checks.independent.caseDigest = '1'.repeat(64)),
    (v: typeof sample) => v.rows[auto].review.green--,
    (v: typeof sample) => (v.rows[auto].grade.changes[0].after = 'a'.repeat(64)),
    (v: typeof sample) => (v.integrated.changes[0].after = 'a'.repeat(64)),
    (v: typeof sample) => (v.integrated.delivered = v.integrated.reviewed),
    (v: typeof sample) => (v.integrated.reviewed = v.integrated.delivered),
    (v: typeof sample) => (v.integrated.changes[0] = v.integrated.changes[1]),
    (v: typeof sample) => {
      v.integrated.changes[1].before = v.rows[auto].grade.changes[1].before = 'a'.repeat(64)
    },
    (v: typeof sample) => v.rows[auto].charge.accountedCny++,
  ]) {
    const copy = structuredClone(sample)
    corrupt(copy)
    expect(() => studioSummary(copy)).toThrow()
  }
})

it('binds the diagnostic budget to the same subset at launch and grading', () => {
  const plan = json('remedy/plan')
  const { schedule, followup } = plan
  expect(diagnosticSchedule(plan)).toEqual([schedule[1]])
  expect(diagnosticSchedule({ schedule })).toEqual(schedule)
  expect(diagnosticSchedule(sample().plan).map((s: { scopeId: string }) => s.scopeId)).toEqual(
    sample().observations.map((s: { scopeId: string }) => s.scopeId),
  )
  for (const override of [
    { singleScope: 'repo-02/new' },
    { singleScope: 'repo-01/any' },
    { singleScope: null },
    { singleScope: '' },
    { taskIds: ['repo-01', 'repo-07'] },
    { taskIds: ['repo-01', 'repo-01'] },
    { taskIds: [] },
    { ceiling: 0 },
    { reservedCny: -1 },
  ])
    expect(() => diagnosticSchedule({ schedule, followup: { ...followup, ...override } })).toThrow()
  for (const invalid of [
    [...schedule, schedule[1]],
    schedule.slice(2),
    [{ ...schedule[1], variant: 'old' }],
    [{ ...schedule[1], engine: 'opencode' }],
  ]) {
    expect(() => diagnosticSchedule({ schedule: invalid, followup })).toThrow()
  }
  expect(() =>
    verifyFollowup({
      ...sample(),
      plan: { ...sample().plan, followup: { ...sample().plan.followup, singleScope: '' } },
    }),
  ).toThrow()
})

it('compares sealed local repeats only with their matching initial model, budgets and task order', () => {
  function loadRound() {
    return {
      source: json('../2026-12-13-repository-evaluation/plan'),
      plan: json('recheck/plan'),
      observations: [...json('recheck/holdout').rows, ...json('recheck/historical').rows],
      activity: json('recheck/activity'),
      interruption: json('recheck/interruption'),
    }
  }
  expect(verifyLocalRepeat(loadRound())).toMatchObject({ observed: 40, timed: 30, interrupted: 1, unstarted: 4 })
  for (const change of [
    (sample: ReturnType<typeof loadRound>) => sample.plan.limits.maxSteps++,
    (sample: ReturnType<typeof loadRound>) => (sample.plan.controls.operatorTemplate = sample.plan.newSha),
    (sample: ReturnType<typeof loadRound>) => (sample.plan.followup.source = 'a'.repeat(64)),
    (sample: ReturnType<typeof loadRound>) => sample.plan.temperature++,
    (sample: ReturnType<typeof loadRound>) => (sample.interruption = null),
    (sample: ReturnType<typeof loadRound>) => (sample.interruption.closed = true),
    (sample: ReturnType<typeof loadRound>) => (sample.interruption.plan = '0'.repeat(64)),
    (sample: ReturnType<typeof loadRound>) => sample.interruption.index--,
    (sample: ReturnType<typeof loadRound>) => (sample.interruption.scopeId = sample.observations.at(-1).scopeId),
    (sample: ReturnType<typeof loadRound>) => sample.interruption.reportedCalls++,
    (sample: ReturnType<typeof loadRound>) => sample.interruption.unstarted++,
    (sample: ReturnType<typeof loadRound>) =>
      (sample.interruption.trialDigest = sample.observations.at(-1).trialDigest),
    (sample: ReturnType<typeof loadRound>) => sample.observations.pop(),
    (sample: ReturnType<typeof loadRound>) => sample.observations.reverse(),
    (sample: ReturnType<typeof loadRound>) => sample.activity.rows.reverse(),
    (sample: ReturnType<typeof loadRound>) => (sample.activity.rows[0].firstWrite = { lowerMs: 100, upperMs: 10 }),
    (sample: ReturnType<typeof loadRound>) => (sample.activity.rows[0].trialDigest = 'a'.repeat(64)),
    (sample: ReturnType<typeof loadRound>) => (sample.activity.rows[0].transport = {}),
    (sample: ReturnType<typeof loadRound>) => sample.activity.rows[0].timing.authorInput.expandedBytes++,
    (sample: ReturnType<typeof loadRound>) => (sample.activity.rows[0].timing.authorInput.referencedCalls = 1000),
    (sample: ReturnType<typeof loadRound>) => sample.activity.rows.pop(),
  ]) {
    const sample = loadRound()
    change(sample)
    expect(() => verifyLocalRepeat(sample)).toThrow()
  }
})

it('separates a source-only replay from the original delivery and the added tests', () => {
  function inputs() {
    return {
      plan: json('recheck/plan'),
      observations: json('recheck/holdout').rows,
      replay: json('recheck/source-only'),
    }
  }
  expect(sourceOnlyReplay(inputs())).toMatchObject({ taskId: 'repo-09', replayed: 2, typed: 2 })
  for (const mutate of [
    (s: ReturnType<typeof inputs>) => s.replay.rows.pop(),
    (s: ReturnType<typeof inputs>) => s.replay.rows.reverse(),
    (s: ReturnType<typeof inputs>) => s.replay.rows[0].independent.green--,
    (s: ReturnType<typeof inputs>) => s.replay.rows[0].publicCheck.total--,
    (s: ReturnType<typeof inputs>) => (s.replay.rows[1].trialDigest = '0'.repeat(64)),
    (s: ReturnType<typeof inputs>) => (s.replay.rows[1].typecheck.code = 1),
    (s: ReturnType<typeof inputs>) => (s.replay.rows[1].failedByTypeError = 0),
    (s: ReturnType<typeof inputs>) =>
      (s.replay.rows[0].patchDigest = s.observations.find(
        (v: { scopeId: string }) => v.scopeId === 'repo-09/new',
      ).patchDigest),
    (s: ReturnType<typeof inputs>) =>
      (s.observations.find((v: { scopeId: string }) => v.scopeId === 'repo-09/opencode').effectiveTests = true),
    (s: ReturnType<typeof inputs>) =>
      (s.observations.find((v: { scopeId: string }) => v.scopeId === 'repo-09/new').files.production = 1),
  ]) {
    const data = inputs()
    mutate(data)
    expect(() => sourceOnlyReplay(data)).toThrow()
  }
})

it('keeps the ten known correction tasks separate from the broader follow-up', () => {
  const sample = {
    source: json('../2026-12-13-repository-evaluation/plan'),
    plan: json('recheck/targeted/plan'),
    observations: [...json('recheck/targeted/holdout').rows, ...json('recheck/targeted/historical').rows],
    activity: json('recheck/targeted/activity'),
  }
  expect(verifyLocalRepeat(sample)).toMatchObject({ observed: 45, timed: 30, interrupted: 0, unstarted: 0 })
  expect(sample.plan.newSha).not.toEqual(json('recheck/plan').newSha)
  expect(json('recheck/targeted/historical').rows).toHaveLength(15)
  sample.observations[0] = json('recheck/holdout').rows[0]
  expect(() => verifyLocalRepeat(sample)).toThrow()
})

it("never promotes the later private patch or borrows its predecessor's test reports", () => {
  const get = () => ({
    plan: json('recheck/targeted/plan'),
    observations: json('recheck/targeted/holdout').rows,
    replay: json('recheck/targeted/source-only'),
    draftOnly: true,
  })
  const sample = get()
  expect(sourceOnlyReplay(sample)).toEqual({ taskId: 'repo-09', replayed: 1, typed: 1 })
  expect(() => sourceOnlyReplay({ ...sample, draftOnly: false })).toThrow()
  expect(() => sourceOnlyReplay({ ...sample, replay: json('recheck/source-only') })).toThrow()
  const old = json('recheck/source-only').rows[0]
  expect(old.patchDigest).not.toEqual(sample.replay.rows[0].patchDigest)
  for (const field of ['patchDigest', 'trialDigest', 'source', 'publicCheck', 'independent', 'typecheck']) {
    const changed = get()
    changed.replay.rows[0][field] = old[field]
    expect(() => sourceOnlyReplay(changed)).toThrow()
  }
  for (const change of [
    (s: ReturnType<typeof get>) => s.replay.rows[0].publicCheck.green--,
    (s: ReturnType<typeof get>) => s.replay.rows[0].independent.total--,
    (s: ReturnType<typeof get>) => (s.replay.rows[0].typecheck.timedOut = true),
    (s: ReturnType<typeof get>) =>
      (s.observations.find((r: { scopeId: string }) => r.scopeId === 'repo-09/new').prReady = true),
    (s: ReturnType<typeof get>) =>
      (s.observations.find((r: { scopeId: string }) => r.scopeId === 'repo-09/new').diagnostic.matchesDelivery =
        true),
  ]) {
    const changed = get()
    change(changed)
    expect(() => sourceOnlyReplay(changed)).toThrow()
  }
})
