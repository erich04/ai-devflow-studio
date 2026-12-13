// @vitest-environment node
import { expect, it } from 'vitest'
import { scoreGenerated, readGenerated, pairedGenerated, focusedGenerated } from './generated-score'
import { studioIssues } from './catalog'
import { createHash } from 'node:crypto'
import { repairAssignment, testPrompt } from './generated-prompts'

it('projects a fixed objective and no reference answer or test oracle to the model', () => {
  for (const n of studioIssues()) {
    const direct = testPrompt(n, 'direct'),
      partition = testPrompt(n, 'partition')
    expect(partition.length).toBeGreaterThan(direct.length)
    expect(direct).toContain('regression.test.mjs')
    expect(partition).toContain('partition the contract')
    expect(direct).not.toMatch(/__observe|__nodeTest|__same|assert\.ok\(/)
  }
})
it('replays all human controls and rejects a simulated or altered score as a paid trial', () => {
  const controls = readGenerated('fixed')
  expect(scoreGenerated(controls, 'direct', false)).toMatchObject({
    n: 12,
    submitted: 12,
    changed: 12,
    delivered: 12,
    killed: 24,
    calls: 0,
  })
  expect(() => scoreGenerated(controls, 'direct', true)).toThrow()
  for (const key of [
    'outcomes',
    'variants',
    'reference',
    'prompt',
    'delivered',
    'issue',
    'spend',
    'comparison',
  ] as const) {
    const damaged = structuredClone(controls)
    Object.assign(damaged[0]!, { [key]: key === 'delivered' ? false : null })
    expect(() => scoreGenerated(damaged, 'direct', false)).toThrow()
  }
})
it('keeps invalid reference behavior or mismatched test identities out of the kill count', () => {
  const rows = readGenerated('fixed')
  const first = rows[0]!
  if (!first.submitted) throw new Error('missing controls')
  first.variants[0]!.result = { state: 'invalid' }
  first.delivered = false
  expect(scoreGenerated(rows, 'direct', false)).toMatchObject({ killed: 23, delivered: 11 })
  first.referenceRun = { state: 'invalid' }
  expect(scoreGenerated(rows, 'direct', false)).toMatchObject({ killed: 22, delivered: 11 })
})

it('focuses on a few independent cases and avoids introducing fixture assumptions', () => {
  const focused = testPrompt(315, 'focused')
  expect(focused).toContain('2–6')
  expect(focused).not.toMatch(/__observe|__nodeTest|__same|assert\.ok\(/)
  expect(focused).not.toEqual(testPrompt(315, 'direct'))
})

it('checks the order, identity, spending and eligibility of each paid pair', () => {
  const rows = readGenerated('paired')
  const paired = pairedGenerated(rows)
  expect(paired.direct.calls + paired.partition.calls).toBe(163)
  expect(paired.direct.delivered + paired.partition.delivered).toBe(2)
  expect(() => pairedGenerated(rows.slice(1))).toThrow()
  const first = rows[0]!
  rows[0] = rows[1]!
  rows[1] = first
  expect(() => pairedGenerated(rows)).toThrow()
})
it('will not award extra model calls or change the question based on hidden answers', () => {
  const rows = readGenerated('fixed').map((r) => ({ ...r, variant: 'focused' as const }))
  expect(() => focusedGenerated(rows)).toThrow()
})

it('requires a replayable contract, counts returns against one envelope and never retries a public success', () => {
  const hash = (s: string) => createHash('sha256').update(s).digest('hex')
  const controls = readGenerated('fixed').map((r) => ({
    ...r,
    variant: 'focused' as const,
    assignment: hash(repairAssignment(r.issue)),
    prompt: hash(testPrompt(r.issue, 'focused')),
  }))
  expect(focusedGenerated(controls, false)).toMatchObject({
    first: { delivered: 12 },
    final: { delivered: 12 },
    returns: 0,
  })
  const t = controls[0]!
  if (!t.submitted) throw Error('missing calibration')
  const { submitted, testHash, revision, comparison, outcomes, variants, referenceRun, delivered, status } = t
  const retry = {
    submitted,
    testHash,
    revision,
    comparison,
    outcomes,
    variants,
    referenceRun,
    delivered,
    status,
  } as const
  Object.assign(t, { retry, repairSpend: t.spend, beforeMs: 10, observed: true, plans: 0 })
  expect(() => focusedGenerated(controls, false)).toThrow()
  const allPass = outcomes[1]!
  Object.assign(t, {
    comparison: 'unchanged',
    testHash: hash('draft'),
    revision: hash('old revision'),
    delivered: false,
    outcomes: Array(4).fill(allPass),
  })
  expect(focusedGenerated(controls, false)).toMatchObject({
    first: { delivered: 11 },
    final: { delivered: 12 },
    returns: 1,
  })
  Object.assign(t, { repairSpend: { ...t.spend, calls: 19, reported: 19 } })
  expect(() => focusedGenerated(controls, false)).toThrow()
})

it('keeps every paid focused task including the four returns without a replacement', () => {
  const trials = readGenerated('focused')
  const scored = focusedGenerated(trials)
  expect(scored).toMatchObject({
    first: { n: 12, delivered: 2 },
    returns: 8,
    final: { n: 12, delivered: 6, killed: 13, calls: 161 },
  })
  const a = trials.find((row) => row.retry?.submitted)!
  expect(a).toBeDefined()
  a.repairSpend!.calls++
  a.repairSpend!.reported++
  a.repairSpend!.bytes = 655360
  expect(() => focusedGenerated(trials)).toThrow()
})

it('keeps the product trial distinct from a prompt experiment and verifies bounded waits against launches', () => {
  const rows = readGenerated('product')
  expect(focusedGenerated(rows, true, 'product')).toMatchObject({
    first: { delivered: 5 },
    final: { n: 12, submitted: 9, delivered: 8, killed: 17, calls: 135 },
    returns: 7,
    plans: 18,
    activity: { waits: 18, inlinePassed: 5, inlineFailed: 13, reads: 0 },
  })
  expect(() => focusedGenerated(rows)).toThrow()
  const row = rows.find((r) => r.activity?.waits)!
  row.activity!.inlinePassed++
  expect(() => focusedGenerated(rows, true, 'product')).toThrow()
  row.activity!.inlinePassed--
  row.guidance = '0'.repeat(64)
  expect(() => focusedGenerated(rows, true, 'product')).toThrow()
})

it('holds a weak real test despite a positive peer opinion and rejects edited outcomes', async () => {
  const { handoffResults, readHandoffs } = await import('./trace-handoff-score')
  const trials = readHandoffs('handoff-observed')
  expect(handoffResults(trials)).toMatchObject({ n: 5, completed: 4, repairs: 2, unselective: 1 })
  const weak = trials.find((row) => row.comparison === 'unchanged')!
  expect(weak).toMatchObject({ stage: 'reviewed', verdict: 'ready', preflight: 'passed', checks: { baseline: 'pass' } })
  weak.comparison = 'changed'
  expect(() => handoffResults(trials)).toThrow()
})
