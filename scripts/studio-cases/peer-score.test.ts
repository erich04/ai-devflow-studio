// @vitest-environment node
import { it, expect } from 'vitest'
import { readLedger, scoreControls, scoreMatched, scoreDelivery } from './peer-score'
it('only credits a mutation finding when the same reviewer policy also accepts the correct control', () => {
  const controls = readLedger('pilot-controls')
  expect(scoreControls(controls)).toMatchObject({
    correctReady: 6,
    mutantReturned: 24,
    paired: 12,
    review: { calls: 155 },
  })
  expect(() => scoreControls(controls.slice(1))).toThrow()
  const changed = structuredClone(controls)
  changed[0]!.first!.hash = 'a'.repeat(64)
  expect(() => scoreControls(changed)).toThrow()
})
it('does not double bill a replay or quietly omit failed resubmissions', () => {
  const rows = readLedger('pilot-matched')
  const summary = scoreMatched(rows)
  expect(summary).toMatchObject({
    n: 12,
    initial: 7,
    author: { calls: 109 },
    self: { submitted: 3, saved: 6, overhead: { calls: 47 } },
    peer: { submitted: 8, readyAndCorrect: 4, overhead: { calls: 58 } },
    actualCalls: 214,
  })
  const drift = structuredClone(rows)
  drift[0]!.self!.first!.revision = 'a'.repeat(64)
  expect(scoreMatched(drift)).toEqual(summary)
  drift[0]!.self!.first!.hash = 'b'.repeat(64)
  expect(() => scoreMatched(drift)).toThrow()
})
it('rejects incomplete cohorts, cost or evidence inconsistent with the recorded calls', () => {
  const rows = readLedger('pilot-matched')
  expect(() => scoreMatched([...rows.slice(1), rows[1]!])).toThrow()
  const unpriced = structuredClone(rows)
  unpriced[0]!.peer!.spend.review.reported--
  expect(() => scoreMatched(unpriced)).toThrow()
  unpriced[0]!.peer!.spend.review.estimatedUsd = null
  expect(scoreMatched(unpriced).peer.overhead.estimatedUsd).toBeNull()
  const masked = structuredClone(rows)
  masked[0]!.peer!.pages![0]!.reason = 'masked'
  expect(() => scoreMatched(masked)).toThrow()
})

it('checks all recorded issues, keeps no-proposal rows and uses the real author wall time', () => {
  expect(scoreDelivery(readLedger('pilot-delivery'))).toMatchObject({ initial: 6, peer: { submitted: 8, fixes: 3 } })
  expect(scoreControls(readLedger('controls'))).toMatchObject({ paired: 17, mutantReady: 1, correctReady: 9 })
  const normal = readLedger('matched'),
    inverse = readLedger('reversed')
  expect(scoreMatched(normal)).toMatchObject({
    n: 12,
    paired: 11,
    initial: 7,
    actualCalls: 212,
    authorMs: 136229,
    self: { submitted: 6 },
    peer: { submitted: 8, readyButWrong: 0 },
  })
  expect(scoreMatched(inverse)).toMatchObject({
    n: 12,
    paired: 11,
    initial: 7,
    actualCalls: 193,
    authorMs: 163858,
    self: { submitted: 7 },
    peer: { submitted: 9, readyButWrong: 1 },
  })
  const mixed = [normal[0]!, ...inverse.slice(1)]
  expect(() => scoreMatched(mixed)).toThrow()
})

it('does not count a review alone or a public test that also fails the reference as delivery', async () => {
  const { handoffResults, readHandoffs } = await import('./trace-handoff-score')
  const first = readHandoffs('handoff-first')
  expect(handoffResults(first)).toMatchObject({ n: 5, completed: 3, failedPublic: 2, paidCalls: 107 })
  expect(() => handoffResults(first.slice(0, 4))).toThrow()
  expect(handoffResults(readHandoffs('handoff-final'))).toMatchObject({
    completed: 4,
    unselective: 1,
    repairs: 2,
    paidCalls: 88,
  })
  const drift = structuredClone(first)
  drift[0]!.checks!.reference = 'fail'
  expect(() => handoffResults(drift)).toThrow()
  const forged = structuredClone(first)
  forged[0]!.independent = 'failed'
  expect(() => handoffResults(forged)).toThrow()
})
