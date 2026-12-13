import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  comparisonResult,
  validLocations,
  type ObservedSuite,
} from '../../apps/desktop/electron/native-coding-regression'
import { studioIssues } from './catalog'
import { focusedAdvice, repairAssignment, testPrompt, type TestPrompt } from './generated-prompts'
import type { Spend } from './peer-provider.mts'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const digest = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/u.test(s)
type Base = {
  issue: number
  variant: TestPrompt
  paid: boolean
  image: string
  prompt: string
  before: string
  reference: string
  privateAuthors: number
  privateDigest: string
  elapsedMs: number
  status: string
  spend: Spend
  protocol: { stage: string; issue: string }[]
}
type Evidence =
  | { submitted: false }
  | {
      submitted: true
      testHash: string
      revision: string
      comparison: string
      outcomes: ObservedSuite[]
      referenceRun: ObservedSuite
      variants: { label: string; digest: string; result: ObservedSuite }[]
      delivered: boolean
    }
type RecordRow = Base &
  Evidence & {
    assignment?: string
    beforeMs?: number
    retry?: Evidence & { status: string }
    repairSpend?: Spend
    observed?: boolean
    plans?: number
    guidance?: string
    activity?: { waits: number; inlinePassed: number; inlineFailed: number; reads: number; edits: number }
  }
type Control = { issue: number; original: string; reviewed: string; rejected: { label: string; digest: string }[] }
function load<T>(file: string): T[] {
  return readFileSync(new URL('../../docs/validation/' + file + '.jsonl', import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
}
export function readGenerated(name: 'fixed' | 'paired' | 'focused' | 'product'): RecordRow[] {
  return load('2026-12-13-test-comparison/' + name)
}

function valid(run: ObservedSuite) {
  if (!('tests' in run)) {
    assert(['invalid', 'unavailable', 'interrupted', 'timed_out'].includes(run.state))
    return
  }
  assert(digest(run.casesDigest) && digest(run.failuresDigest))
  assert(
    Number.isSafeInteger(run.tests) &&
      run.tests > 0 &&
      run.tests <= 10000 &&
      Number.isSafeInteger(run.assertionsFailed) &&
      run.assertionsFailed >= 0 &&
      run.assertionsFailed <= run.tests,
  )
  if (run.locations !== undefined)
    assert(
      validLocations(run.locations, 1, run.assertionsFailed) &&
        Boolean(run.locations.length) === Boolean(run.assertionsFailed),
    )
  assert.equal(run.state, run.assertionsFailed ? 'assertions' : 'passed')
  assert.equal(run.failuresDigest === sha('[]'), run.assertionsFailed === 0)
}

function checkSpend(s: Spend, paid: boolean, optional = false): asserts s is Spend & { estimatedUsd: number } {
  for (const x of [s.calls, s.input, s.cached, s.output, s.bytes]) assert(Number.isSafeInteger(x) && x >= 0)
  assert(
    s.calls <= 18 &&
      s.bytes <= 640 * 1024 &&
      s.output <= s.calls * 3072 &&
      s.cached <= s.input &&
      s.reported === s.calls,
  )
  assert(paid ? optional || s.calls > 0 : s.calls === 0)
  assert(s.estimatedUsd !== null && Number.isFinite(s.estimatedUsd) && s.estimatedUsd >= 0)
  if (!s.calls) assert(!s.input && !s.output && !s.bytes && !s.estimatedUsd)
}

export function scoreGenerated(rows: RecordRow[], variant: TestPrompt, paid = true) {
  const fixed = paid ? readGenerated('fixed') : []
  const refs = load<Control>('2026-12-12-studio-cases/controls')
  const trials = rows.filter((r) => r.variant === variant)
  assert.deepEqual(
    trials.map((r) => r.issue),
    studioIssues(),
  )
  assert.equal(new Set(trials.map((r) => r.image)).size, 1)
  let calls = 0,
    input = 0,
    output = 0,
    cached = 0,
    estimatedUsd = 0,
    elapsedMs = 0
  let submitted = 0,
    changed = 0,
    unchanged = 0,
    candidateFailed = 0,
    inconclusive = 0,
    referencePassed = 0,
    killed = 0,
    changedKills = 0,
    delivered = 0
  const cases = []
  for (const t of trials) {
    const ref = refs.find((r) => r.issue === t.issue)!
    assert(
      t.paid === paid && /^node@sha256:[a-f0-9]{64}$/u.test(t.image) && t.prompt === sha(testPrompt(t.issue, variant)),
    )
    if (paid) {
      const anchor = fixed.find((x) => x.issue === t.issue)
      assert(anchor && anchor.image === t.image && anchor.privateDigest === t.privateDigest)
    }
    assert(
      t.before === ref.original && t.reference === ref.reviewed && t.privateAuthors === 1 && digest(t.privateDigest),
    )
    assert(t.elapsedMs > 0 && Number.isSafeInteger(t.elapsedMs))
    const s = t.spend
    checkSpend(s, paid)
    calls += s.calls
    input += s.input
    output += s.output
    cached += s.cached
    estimatedUsd += s.estimatedUsd
    elapsedMs += t.elapsedMs
    if (!t.submitted) {
      assert(t.submitted === false && t.status !== 'review' && !('delivered' in t))
      cases.push({ issue: t.issue, outcome: 'missing', killed: 0 })
      continue
    }
    assert(t.status === 'review' && digest(t.testHash) && digest(t.revision))
    assert(t.outcomes.length > 0 && t.outcomes.length <= 4)
    t.outcomes.forEach(valid)
    const result = comparisonResult(t.outcomes)
    assert.equal(result.status, t.comparison)
    submitted++
    if (result.status === 'changed') changed++
    else if (result.status === 'unchanged') unchanged++
    else if (result.status === 'candidate_failed') candidateFailed++
    else inconclusive++
    const clean = t.referenceRun
    valid(clean)
    if (clean.state === 'passed') referencePassed++
    assert(t.variants.length === 2)
    let hits = 0
    for (const [i, bad] of t.variants.entries()) {
      const anchor = ref.rejected[i]!
      assert(bad.label === anchor.label && bad.digest === anchor.digest)
      valid(bad.result)
      if (
        clean.state === 'passed' &&
        bad.result.state === 'assertions' &&
        bad.result.casesDigest === clean.casesDigest &&
        bad.result.tests === clean.tests
      )
        hits++
    }
    killed += hits
    const candidate = t.outcomes[1]
    const consistent =
      result.status === 'changed' &&
      clean.state === 'passed' &&
      candidate?.state === 'passed' &&
      candidate.casesDigest === clean.casesDigest &&
      candidate.tests === clean.tests
    if (consistent) changedKills += hits
    assert.equal(t.delivered, !!consistent && hits === 2)
    if (t.delivered) delivered++
    cases.push({ issue: t.issue, outcome: t.comparison, killed: hits, reference: clean.state, delivered: t.delivered })
  }
  return {
    n: trials.length,
    submitted,
    changed,
    unchanged,
    candidateFailed,
    inconclusive,
    referencePassed,
    killed,
    changedKills,
    delivered,
    calls,
    input,
    output,
    cached,
    estimatedUsd,
    elapsedMs,
    cases,
  }
}

export function pairedGenerated(rows: RecordRow[]) {
  assert.equal(rows.length, 2 * studioIssues().length)
  for (const [i, n] of studioIssues().entries()) {
    const [first, second] = rows.slice(i * 2, i * 2 + 2)
    assert(
      first?.issue === n &&
        second?.issue === n &&
        first.image === second.image &&
        first.privateDigest === second.privateDigest,
    )
    assert.equal(first.variant, i % 2 === 0 ? 'direct' : 'partition')
    assert.notEqual(second.variant, first.variant)
  }
  return { direct: scoreGenerated(rows, 'direct'), partition: scoreGenerated(rows, 'partition') }
}

// Both passes keep the same denominator. An attempted return without a usable
// new submission counts as missing, never "best of two" with hidden feedback.
export function focusedGenerated(rows: RecordRow[], paid = true, mode: 'focused' | 'product' = 'focused') {
  assert(rows.length === studioIssues().length && rows.every((row) => row.variant === mode))
  const activity = { waits: 0, inlinePassed: 0, inlineFailed: 0, reads: 0, edits: 0 }
  const first = scoreGenerated(
    rows.map((t) => ({ ...t, elapsedMs: t.beforeMs ?? t.elapsedMs })),
    mode,
    paid,
  )
  let returns = 0,
    observations = 0,
    plans = 0
  const after: RecordRow[] = rows.map((t) => {
    assert.equal(t.assignment, sha(repairAssignment(t.issue)))
    if (mode === 'product') assert.equal(t.guidance, sha(focusedAdvice))
    if (!t.submitted || t.comparison === 'changed') {
      assert(
        t.retry === undefined &&
          t.repairSpend === undefined &&
          t.beforeMs === undefined &&
          t.observed === undefined &&
          t.plans === undefined &&
          t.activity === undefined,
      )
      return t
    }
    returns++
    const {
      retry,
      repairSpend: b,
      spend: a,
      beforeMs,
      issue,
      variant,
      image,
      prompt,
      before,
      reference,
      privateAuthors,
      privateDigest,
      elapsedMs,
      protocol,
    } = t
    assert(retry && b && beforeMs && beforeMs <= elapsedMs && typeof t.observed === 'boolean')
    assert(t.plans !== undefined && Number.isSafeInteger(t.plans) && t.plans >= 0)
    assert(Number.isSafeInteger(elapsedMs))
    plans += t.plans
    if (mode === 'product') {
      const count = t.activity
      assert(count && count.waits <= t.plans && count.inlinePassed + count.inlineFailed <= count.waits)
      for (const key of Object.keys(activity) as Array<keyof typeof activity>) {
        assert(Number.isSafeInteger(count[key]) && count[key] >= 0)
        activity[key] += count[key]
      }
    }
    if (t.observed) observations++
    checkSpend(a, paid)
    checkSpend(b, paid, true)
    if (retry.submitted)
      assert(t.observed && (!paid || b.calls) && retry.revision !== t.revision && retry.testHash !== t.testHash)
    const spend = {
      calls: a.calls + b.calls,
      bytes: a.bytes + b.bytes,
      input: a.input + b.input,
      output: a.output + b.output,
      cached: a.cached + b.cached,
      reported: a.reported + b.reported,
      estimatedUsd: a.estimatedUsd + b.estimatedUsd,
    }
    return {
      ...retry,
      issue,
      variant,
      paid,
      image,
      prompt,
      before,
      reference,
      privateAuthors,
      privateDigest,
      elapsedMs,
      protocol,
      spend,
    }
  })
  const final = scoreGenerated(after, mode, paid)
  return {
    first,
    final,
    returns,
    observations,
    plans,
    ...(mode === 'product' && { activity }),
    repairCalls: final.calls - first.calls,
    extraUsd: final.estimatedUsd - first.estimatedUsd,
  }
}
