// @vitest-environment node
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { schedule } from './protocol'
import { panel, score, validateRows, type Trial } from './score'

const no = [{ hash: 'b'.repeat(64), passed: [], failed: ['check'], calls: 1, changed: 1 }]
const yes = [{ hash: 'c'.repeat(64), passed: ['check'], failed: [], calls: 1, changed: 1 }]
function trial(index = 0): Trial {
  const t = schedule()[index]!
  return {
    index,
    arm: t.arm,
    scenario: t.id,
    category: t.category,
    split: t.split,
    fingerprint: t.fingerprint,
    image: 'node@sha256:' + 'a'.repeat(64),
    baseline: '0'.repeat(64),
    controls: ['check'],
    baselineFailures: ['check'],
    provider: 'deepseek',
    model: 'deepseek-flash',
    ok: true,
    calls: 1,
    reported: 1,
    priced: 1,
    inputTokens: 16,
    outputTokens: 4,
    cacheReadTokens: 8,
    estimatedUsd: 0.02,
    assessments: yes,
    firstCandidateMs: 20,
    elapsedMs: 50,
    toolStats: null,
    folds: 0,
    approvals: [],
    trace: [],
    stage: 'judge',
    pause: '',
    blocked: '',
  }
}
describe('first observed trial only', () => {
  it('separates no candidate, blind repair attempts, error proposals, delivery and missing observations', () => {
    const ok = trial()
    const result = score([
      ok,
      { ...ok, assessments: [...no, ...yes] },
      { ...ok, ok: false, assessments: no },
      { ...ok, firstCandidateMs: null, ok: false, assessments: [] },
    ])
    expect(result).toMatchObject({
      trials: 4,
      pass1: 1,
      passed: 2,
      failedFirst: 2,
      wrongLast: 1,
      noCandidate: 1,
      repairs: 1,
      recovered: 1,
      tokensPerSuccess: 40,
      estimatedUsdPerSuccess: 0.04,
      wrongDeliveryRate: null,
      ineffectiveRate: null,
      firstWriteMedianMs: null,
      firstCandidateMedianMs: 20,
      firstCandidateObserved: 3,
      contextLossRate: null,
    })
  })
  it('does not impute free/complete when usage is missing', () => {
    const bad = { ...trial(), ok: false, priced: 0, estimatedUsd: null, reported: 0 }
    expect(score([trial(), bad])).toMatchObject({
      pass1: 1,
      passed: 1,
      unknownCostTrials: 1,
      unknownUsageTrials: 1,
      estimatedUsdPerSuccess: null,
      tokensPerSuccess: null,
      cacheRate: null,
    })
    expect(score([{ ...trial(), assessments: [], ok: false }]).tokensPerSuccess).toBeNull()
  })
  it('does not mix paid and replay, duplicates, mismatched or incomplete panels', () => {
    const good = trial()
    expect(() => validateRows([good], false)).not.toThrow()
    expect(() => validateRows([good], true)).toThrow()
    for (const extra of [
      good,
      { ...trial(1), reported: 0 },
      { ...trial(1), fingerprint: 'x' },
      { ...trial(1), provider: 'fixture' },
      { ...trial(1), baseline: '1'.repeat(64) },
      { ...trial(1), assessments: [{ ...no[0]!, failed: [] }] },
    ])
      expect(() => validateRows([good, extra], false)).toThrow()
  })
})

it('rebuilds the frozen 120-trial panel from the published redacted receipts', () => {
  const read = (file: string) =>
    readFileSync(
      new URL('../../docs/validation/2026-12-12-runtime-evidence/delivery-v1/' + file, import.meta.url),
      'utf8',
    )
  const rows = read('trials.jsonl')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line) as Trial)
  expect(rows).toHaveLength(120)
  expect(panel(rows)).toEqual(JSON.parse(read('summary.json')))
})
