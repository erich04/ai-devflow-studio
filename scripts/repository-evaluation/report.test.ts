// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { buildReport, summarizeGroup } from './report.mjs'
import { sha } from './study.mjs'

const success = {
  caseDigest: 'd'.repeat(64),
  passed: true,
  code: 0,
  green: 4,
  total: 4,
  red: 0,
  reportDigest: 'b'.repeat(64),
}
const task = (variant: string) => ({
  taskId: 'repo-01',
  variant,
  engine: 'native-v3',
  scopeId: 'repo-01/' + variant,
})
const fixture = (variant: string) => ({
  ...task(variant),
  model: 'deepseek-flash',
  provider: 'deepseek',
  trial: 1,
  trialDigest: 'a'.repeat(64),
  seal: { when: 'post_grade', stateDigest: 'e'.repeat(64), gradeDigest: 'f'.repeat(64) },
  ledgerDigest: 'c'.repeat(64),
  patchDigest: sha('changes'),
  files: {
    production: 2,
    productionPaths: ['packages/a.ts', 'apps/ui.ts'],
    protected: [],
    newTests: ['apps/a.test.ts'],
  },
  requiresTest: true,
  metrics: { humanInterventions: 0 },
  scriptedActions: 2,
  claimedCompleted: true,
  durationMs: 3000,
  costUsd: 0.03,
  knownCostCny: 0.2,
  reservedCny: 0,
  accountedCny: 0.2,
  charge: { tier: 'off_peak', knownCostCny: 0.1, reservedCny: 0, accountedCny: 0.1 },
  status: 'completed',
  independent: success,
  expected: 4,
  publicCheck: success,
  publicExpected: 4,
  typecheck: { code: 0, timedOut: false },
  before: {
    caseDigest: 'd'.repeat(64),
    reproduced: true,
    passed: false,
    code: 1,
    total: 2,
    green: 0,
    red: 2,
    failedAssertions: 2,
    skipped: 0,
    timedOut: false,
    errors: 0,
    reportDigest: 'c'.repeat(64),
  },
  after: { ...success, total: 2, green: 2 },
  independentPassed: true,
  prReady: true,
  effectiveTests: true,
  publicPassed: true,
  falseSuccess: false,
  diagnostic: {},
  delivery: 'managed',
})

describe('blind study accounting', () => {
  it('checks the ledger anchor, tool refusals and independent plan diagnostics', () => {
    const plan = {
      model: 'deepseek-flash',
      schedule: [task('old')],
      maxCny: 27,
      calibration: { chargedUpperBoundCny: 1.94 },
    }
    const author = {
      authors: 1,
      drafts: 2,
      coverageGaps: 1,
      firstCoverageGap: true,
      selections: 1,
      truncated: 0,
      preflightPassed: 1,
      preflightFailed: 0,
    }
    const progress = {
      read: true,
      edited: false,
      ranPlan: false,
      proposed: false,
      revision: false,
      planRejected: true,
      rootUnknown: true,
    }
    const row = { ...fixture('old'), author }
    expect(summarizeGroup([{ ...row, progress }, row], 2).progress).toEqual({
      observed: 1,
      read: 1,
      edited: 0,
      ranPlan: 0,
      proposed: 0,
      revision: 0,
      planRejected: 1,
      rootUnknown: 1,
      rejectedAndUnknown: 1,
    })
    const view = { privateOmissions: 2, visibleChanges: 3, patchDigest: row.patchDigest, matchesDelivery: true }
    const withView = (candidateView: object) =>
      buildReport(plan, [
        { ...row, diagnostic: { patchDigest: sha('raw') }, seal: { ...row.seal, candidateView } },
      ])
    expect(() => withView(view)).not.toThrow()
    expect(() => withView({ ...view, matchesDelivery: false })).toThrow(/Invalid trial/)
    expect(() => withView({ ...view, privateOmissions: -1 })).toThrow(/Invalid trial/)
    expect(() => withView({ ...view, privateOmissions: 0 })).toThrow(/Invalid trial/)
    expect(() => withView({ ...view, visibleChanges: 0 })).toThrow(/Invalid trial/)
    const policy = { approved: 1, rejected: 3, shell: 2, unsupported: 1, gitWrite: 0, other: 0 }
    expect(() => buildReport(plan, [row])).not.toThrow()
    for (const patch of [
      { ledgerDigest: '' },
      { initialReply: 'analysis' },
      { policy },
      { progress: { ...progress, secret: 'PRIVATE' } },
      { progress: { ...progress, read: 1 } },
      { progress: { read: true } },
      { author: { ...author, drafts: 0 } },
      { author: { ...author, coverageGaps: 0 } },
      { author: { ...author, truncated: -1 } },
      { author: { ...author, preflightFailed: 2 } },
    ])
      expect(() => buildReport(plan, [{ ...row, ...patch }])).toThrow()
    const agent = { ...task('opencode'), engine: 'opencode' }
    const external = { ...row, ...agent, author: null, policy }
    const third = { ...plan, schedule: [agent] }
    expect(() => buildReport(third, [external])).not.toThrow()
    expect(() => buildReport(third, [{ ...external, progress }])).toThrow()
    for (const edit of [{ shell: 1 }, { approved: -1 }, { other: 0.5 }])
      expect(() => buildReport(third, [{ ...external, policy: { ...policy, ...edit } }])).toThrow()
  })
  it('requires a consistent baseline assertion failure for every successful test claim', () => {
    const plan = {
      model: 'deepseek-flash',
      schedule: [task('old')],
      maxCny: 27,
      calibration: { chargedUpperBoundCny: 1.94 },
    }
    const row = fixture('old')
    expect(() => buildReport(plan, [row])).not.toThrow()
    expect(() => buildReport({ ...plan, closure: 1 }, [row])).toThrow()
    expect(() =>
      buildReport({ ...plan, closure: 1 }, [{ ...row, seal: { ...row.seal, when: 'trial_closed' } }]),
    ).not.toThrow()
    expect(() => buildReport(plan, [{ ...row, seal: { ...row.seal, gradeDigest: '' } }])).toThrow()
    for (const invalid of [
      { caseDigest: 'a'.repeat(64) },
      { code: 0 },
      { passed: true },
      { total: 3 },
      { green: 1 },
      { timedOut: true },
      { errors: 1 },
      { error: 'incomplete_suite' },
      { skipped: 1 },
      { reportDigest: 'no' },
      { red: 0 },
      { failedAssertions: 1 },
    ]) {
      const before = { ...row.before, ...invalid }
      expect(() => buildReport(plan, [{ ...row, before }])).toThrow()
      const patchDigest = 'f'.repeat(64)
      const privateReplay = {
        scopeId: row.scopeId,
        artifact: 'C',
        patchDigest,
        passesReference: true,
        independent: success,
        before,
        after: row.after,
        effectiveTests: true,
      }
      expect(() =>
        buildReport(plan, [
          { ...row, privateReplay, diagnostic: { patchDigest, newTests: ['apps/test.test.ts'] } },
        ]),
      ).toThrow()
    }
  })
  it('measures engineering cost over the whole group, including failures', () => {
    const lost = {
      ...fixture('new'),
      taskId: 'repo-02',
      scopeId: 'repo-02/new',
      claimedCompleted: false,
      independentPassed: false,
      status: 'waiting_input',
      prReady: false,
      delivery: 'absent',
      files: { production: 0, productionPaths: [], newTests: [], protected: [] },
      effectiveTests: false,
      independent: { passed: false, total: 4, red: 1, green: 3 },
      publicPassed: false,
      publicCheck: undefined,
    }
    const summary = summarizeGroup([fixture('new'), lost], 2)
    expect(summary).toMatchObject({
      observed: 2,
      missing: 0,
      referencePass: 1,
      prReady: 1,
      questions: 1,
      humanReplies: 0,
      scriptedActions: 4,
      crossFilePass: 1,
      averageMsPerSuccess: 6000,
      estimatedCnyPerSuccess: 0.2,
    })
  })
  it('does not credit a passing private candidate as an accepted change', () => {
    const candidate = {
      ...fixture('old'),
      claimedCompleted: false,
      delivery: 'managed',
      files: { production: 0, protected: [], newTests: [], productionPaths: [] },
      prReady: false,
      independentPassed: false,
      effectiveTests: false,
      publicPassed: false,
      publicCheck: undefined,
      independent: { passed: false, total: 4, red: 1, green: 3 },
      privateReplay: { passesReference: true, artifact: 'C' },
    }
    expect(summarizeGroup([candidate], 2)).toMatchObject({
      referencePass: 0,
      prReady: 0,
      privatePass: 1,
      observed: 1,
      missing: 1,
      estimatedCnyPerSuccess: null,
    })
  })
  it('does not use unknown cost or unevaluated trials as zero', () => {
    const row = {
      ...fixture('old'),
      costUsd: null,
      charge: { tier: 'upper_bound', knownCostCny: 0.1, accountedCny: 0.5, reservedCny: 0.4 },
    }
    expect(summarizeGroup([row], 1)).toMatchObject({
      unknownCost: 1,
      estimatedCnyPerSuccess: null,
      reservedCny: 0.4,
    })
    expect(summarizeGroup([], 10)).toMatchObject({
      observed: 0,
      missing: 10,
      estimatedCnyPerSuccess: null,
      averageMsPerSuccess: null,
    })
  })
  it('rejects duplicates and tampered verdicts, keeps missing slots and separates the historical sample', () => {
    const study = {
      schedule: [task('old'), task('new')],
      model: 'deepseek-flash',
      maxCny: 27,
      calibration: { chargedUpperBoundCny: 1.94 },
    }
    expect(() => buildReport(study, [fixture('old'), fixture('old')])).toThrow(/duplicate/i)
    expect(() => buildReport(study, [{ ...fixture('old'), model: 'other' }])).toThrow(/trial/i)
    expect(() => buildReport(study, [{ ...fixture('old'), independent: { ...success, passed: false } }])).toThrow(
      /verdict/i,
    )
    expect(buildReport(study, [fixture('old')])).toMatchObject({
      releaseReady: false,
      missing: ['repo-01/new'],
      historical: {},
      holdout: { new: { missing: 1 } },
    })
  })
})

it('records offline inference separately, refuses mixed models and forged reference diagnostics', () => {
  const plan = {
    provider: 'loopback',
    model: 'qwen3.5-4b-local',
    maxCny: 0,
    calibration: { chargedUpperBoundCny: 0 },
    schedule: [task('old')],
  }
  const row = {
    ...fixture('old'),
    provider: plan.provider,
    model: plan.model,
    costUsd: 0,
    accountedCny: 0,
    knownCostCny: 0,
    charge: { tier: 'local', accountedCny: 0, knownCostCny: 0, reservedCny: 0 },
    calls: 20,
    unknown: 2,
  }
  expect(buildReport(plan, [row])).toMatchObject({
    observed: 1,
    accountedCny: 0,
    releaseReady: false,
    holdout: { old: { incompleteCalls: 2, modelCalls: 20 } },
  })
  for (const patch of [
    { provider: 'deepseek' },
    { model: 'another' },
    { knownCostCny: 0.01 },
    { costUsd: 1 },
    { unknown: 21 },
    { referenceWitness: { scopeId: 'repo-02/old', observed: success } },
  ])
    expect(() => buildReport(plan, [{ ...row, ...patch }])).toThrow()
})

it('does not accept a fabricated success from skipped, missing or contradictory assertions', () => {
  const plan = {
    model: 'deepseek-flash',
    maxCny: 27,
    calibration: { chargedUpperBoundCny: 1.94 },
    schedule: [task('old')],
  }
  for (const patch of [{ code: 1 }, { skipped: 1 }, { red: 1 }, { timedOut: true }, { reportDigest: undefined }]) {
    expect(() => buildReport(plan, [{ ...fixture('old'), independent: { ...success, ...patch } }])).toThrow()
  }
  expect(() => buildReport(plan, [{ ...fixture('old'), status: 'paused' }])).toThrow()
})

it('keeps reply shape separate from acceptance and counts missing observations', () => {
  const rows = ['analysis', 'analysis', 'changes', 'other', null].map((initialReply) => ({
    ...fixture('old'),
    engine: 'native-v2',
    initialReply,
  }))
  expect(summarizeGroup(rows, 5).editReplies).toEqual({ analysis: 2, changes: 1, other: 1, missing: 1 })
})
