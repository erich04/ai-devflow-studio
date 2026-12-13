// @vitest-environment node
import { expect, it } from 'vitest'
import { discrimination, readTrials, score } from './score'

it('counts failed behavior only against generated checks that also accept the reviewed module', () => {
  const round = readTrials('preflight').find((row) => row.issue === 313)!.rounds[0]!
  expect(discrimination(round)).toEqual({ acceptsReviewed: true, distinguishes: true, detects: 2 })
  for (const reviewed of [null, 'failed', 'invalid'] as const)
    expect(discrimination({ ...round, reviewed }).detects).toBe(0)
  expect(discrimination({ ...round, probes: [{ label: 'broken import', status: 'invalid' }] }).detects).toBe(0)
  expect(discrimination({ ...round, baseline: 'passed' }).distinguishes).toBe(false)
  expect(discrimination(undefined)).toEqual({ acceptsReviewed: false, distinguishes: false, detects: 0 })
})
it('keeps every sampled issue and incomplete charge, and never counts a repair as first pass', () => {
  const original = readTrials('original')
  const preflight = readTrials('preflight')
  const compact = readTrials('compact')
  expect(score(original)).toMatchObject({
    tasks: 12,
    candidates: 12,
    firstPass: 7,
    finalPass: 8,
    acceptsReviewed: 2,
    replayable: 8,
    detects: 3,
    calls: 91,
    author: 23,
    missingUsage: 0,
  })
  expect(score(preflight)).toMatchObject({
    tasks: 12,
    candidates: 12,
    firstPass: 6,
    finalPass: 6,
    acceptsReviewed: 4,
    replayable: 12,
    detects: 7,
    calls: 95,
    author: 20,
    missingUsage: 1,
  })
  expect(preflight.filter((t) => t.estimatedUsd === null).map((t) => t.issue)).toEqual([325])
  expect(score(compact)).toMatchObject({
    tasks: 12,
    candidates: 8,
    firstPass: 5,
    finalPass: 6,
    acceptsReviewed: 3,
    replayable: 8,
    detects: 6,
    calls: 64,
    author: 27,
    missingUsage: 0,
  })
  const coverage = readTrials('coverage')
  expect(score(coverage)).toMatchObject({
    tasks: 12,
    candidates: 12,
    firstPass: 7,
    finalPass: 7,
    acceptsReviewed: 4,
    replayable: 12,
    detects: 8,
    calls: 96,
    author: 24,
    missingUsage: 0,
    falsePositive: 2,
    falseNegative: 4,
  })
  const common = new Set(original.filter((t) => t.rounds[0]!.reviewed !== null).map((t) => t.issue))
  expect(
    [original, preflight, compact, coverage].map((rows) => score(rows.filter((t) => common.has(t.issue))).detects),
  ).toEqual([3, 7, 6, 6])
})
