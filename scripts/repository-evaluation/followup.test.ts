// @vitest-environment node
import { expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { verifyFollowup, verifyPublicControls, studioSummary } from './followup.mjs'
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
