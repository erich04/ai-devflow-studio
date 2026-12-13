// @vitest-environment node
import { test, expect } from 'vitest'
import { pairedComparison, compareCohorts } from './comparison.mjs'
const make = (name: string, yes: boolean) => ({
  scopeId: name,
  taskId: name.split('/')[0],
  variant: name.split('/')[1],
  provider: 'loopback',
  model: 'local',
  independentPassed: yes,
  delivery: 'managed',
  claimedCompleted: yes,
  stop: yes ? 'reported_complete' : 'needs_input',
})
const accepted = (item: ReturnType<typeof make>) => item.claimedCompleted && item.independentPassed
test('only compares the exact same task and provider and never reports a lift over missing pairs', () => {
  const rows = [make('a/old', true), make('a/new', false), make('b/old', false)]
  expect(pairedComparison(['a', 'b'], rows, 'old', 'new', accepted)).toEqual({
    both: 0,
    leftOnly: 1,
    rightOnly: 0,
    neither: 0,
    missing: 1,
    delta: null,
  })
  rows.push(make('b/new', true))
  expect(pairedComparison(['a', 'b'], rows, 'old', 'new', accepted)).toMatchObject({
    leftOnly: 1,
    rightOnly: 1,
    delta: 0,
  })
  expect(pairedComparison(['b'], rows, 'old', 'new', accepted).delta).toBe(1)
  rows[3]!.model = 'other'
  expect(() => pairedComparison(['b'], rows, 'old', 'new', accepted)).toThrow(/mismatch/)
})
test('counts a private replay only as a diagnostic, with separate gates and null unit cost on zero deliveries', () => {
  const plan = {
    tasks: [{ id: 'repo-01' }, { id: 'devflow-history-01', category: 'recovery' }],
    fullReleaseGates: {
      minimumQualifiedTasks: 30,
      falseSuccessMaximum: 0,
      complexCategories: ['recovery'],
      complexV3AbsolutePassRateGainOverV2: 0.1,
      maxMeanV3CostPerIndependentlyPassedTaskUsd: 10,
      maxMedianV3DurationMs: 900000,
    },
  }
  const rows = ['old', 'new', 'opencode'].map((v) => ({
    ...make('repo-01/' + v, false),
    files: { production: 2 },
    privateReplay: { passesReference: true },
  }))
  const r = compareCohorts(plan, rows)
  expect(r.holdout.oldToNew.verified).toMatchObject({ neither: 1, delta: 0 })
  expect(r.holdout.oldToNew.privateOnly).toMatchObject({ both: 1 })
  expect(r.historical.complex.verified).toMatchObject({ missing: 1, delta: null })
  expect(r.historical.meanCostUsd).toBeNull()
  expect(r.historical.gates).toMatchObject({ qualification: false, complexGain: null, knownUnitCost: null })
})
