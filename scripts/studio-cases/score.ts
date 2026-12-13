import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { studioIssues, studioWorkload } from './catalog'

type Control = {
  issue: number
  original: string
  reviewed: string
  passed: string[]
  rejected: { label: string; digest: string; failed: string[] }[]
}

type Outcome = 'passed' | 'failed' | 'invalid'
type Round = {
  hash: string
  plan: string
  calls: number
  passed: string[]
  failed: string[]
  baseline: Outcome
  candidate: Outcome
  reviewed: Outcome | null
  probes: { label: string; status: Outcome }[]
}
type Trial = {
  issue: number
  wave: string
  image: string
  baseline: string
  baselineFailures: string[]
  ok: boolean
  calls: number
  acceptanceCalls: number
  implementationCalls: number
  reported: number
  priced: number
  inputTokens: number
  outputTokens: number
  estimatedUsd: number | null
  preflight: { status: string; fail: number; pass: number }[]
  rounds: Round[]
}

export function discrimination(r: Round | undefined) {
  const acceptsReviewed = r?.reviewed === 'passed'
  const distinguishes = acceptsReviewed && r.baseline === 'failed'
  const detects = acceptsReviewed ? r.probes.filter((p) => p.status === 'failed').length : 0
  return { acceptsReviewed, distinguishes, detects }
}

const digest = /^[a-f0-9]{64}$/
const validOutcome = (s: Outcome) => ['passed', 'failed', 'invalid'].includes(s)
function load<T extends { issue: number }>(name: string) {
  const file = new URL('../../docs/validation/2026-12-12-studio-cases/' + name + '.jsonl', import.meta.url)
  const rows: T[] = readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.deepEqual(rows.map((r) => r.issue).sort(), studioIssues().sort())
  return rows
}

export function readTrials(wave: string) {
  assert(/^[a-z]+$/.test(wave))
  const controls = load<Control>('controls')
  const rows = load<Trial>(wave)
  assert(new Set(rows.map((t) => t.image)).size === 1)
  for (const t of rows) {
    const c = controls.find((c) => c.issue === t.issue)!
    const labels = studioWorkload(t.issue).studio!.checks.map(([id]) => id)
    assert.deepEqual(c.passed, labels)
    assert(t.wave === wave && /^node@sha256:[a-f0-9]{64}$/.test(t.image))
    assert(
      c.original === t.baseline &&
        t.baselineFailures.length > 0 &&
        t.baselineFailures.every((id) => labels.includes(id)),
    )
    assert(c.rejected.length === 2 && new Set(c.rejected.map((m) => m.label)).size === 2)
    const hashes = [c.original, c.reviewed, ...c.rejected.map((m) => m.digest)]
    assert(hashes.every((h) => digest.test(h)) && new Set(hashes).size === hashes.length)
    for (const m of c.rejected)
      assert(m.failed.length && m.failed.length < labels.length && m.failed.every((id) => labels.includes(id)))
    assert(
      t.calls >= 1 &&
        t.calls <= 18 &&
        t.calls === t.acceptanceCalls + t.implementationCalls &&
        t.priced <= t.reported &&
        t.reported <= t.calls,
    )
    assert(t.priced === t.calls ? typeof t.estimatedUsd === 'number' && t.estimatedUsd > 0 : t.estimatedUsd === null)
    assert(t.rounds.length <= 2 && t.ok === (t.rounds.at(-1)?.failed.length === 0 && t.calls === t.reported))
    let previous = 0
    for (const r of t.rounds) {
      assert.deepEqual([...r.passed, ...r.failed].sort(), [...labels].sort())
      assert(r.calls > previous && r.calls <= t.calls && digest.test(r.hash) && digest.test(r.plan))
      previous = r.calls
      assert(validOutcome(r.baseline) && validOutcome(r.candidate))
      if (r.reviewed === null) assert(wave === 'original' && [315, 317, 318, 321].includes(t.issue) && !r.probes.length)
      else {
        assert(validOutcome(r.reviewed) && r.probes.every((p) => validOutcome(p.status)))
        assert.deepEqual(
          r.probes.map((p) => p.label),
          c.rejected.map((m) => m.label),
        )
      }
    }
    if (wave === 'original') assert(!t.preflight.length)
    else assert(t.preflight.filter((p) => p.status === 'valid').length >= t.rounds.length)
  }
  return rows
}

// First plans only. A repair uses a changed baseline and must never silently
// replace an earlier test. Include missing candidates in the host denominator.
export function score(rows: Trial[]) {
  const total = (fn: (t: Trial) => number) => rows.reduce((sum, t) => sum + fn(t), 0)
  const first = rows.flatMap((t) => t.rounds.slice(0, 1))
  const results = first.map(discrimination)
  return {
    tasks: rows.length,
    candidates: first.length,
    firstPass: first.filter((r) => !r.failed.length).length,
    finalPass: rows.filter((t) => t.ok).length,
    falsePositive: first.filter((r) => r.failed.length && r.candidate === 'passed').length,
    falseNegative: first.filter((r) => !r.failed.length && r.candidate === 'failed').length,
    replayable: first.filter((r) => r.reviewed !== null).length,
    acceptsReviewed: results.filter((r) => r.acceptsReviewed).length,
    distinguishes: results.filter((r) => r.distinguishes).length,
    detects: results.reduce((sum, r) => sum + r.detects, 0),
    calls: total((t) => t.calls),
    author: total((t) => t.acceptanceCalls),
    missingUsage: total((t) => t.calls - t.reported),
    recordedTokens: total((t) => t.inputTokens + t.outputTokens),
    estimatedCompleteRunsUsd: Number(total((t) => t.estimatedUsd ?? 0).toFixed(9)),
  }
}
