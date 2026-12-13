import assert from 'node:assert/strict'
import { arms, schedule, type Arm } from './protocol'
import type { summarizeTools } from './instrument'

export type Trial = {
  index: number
  arm: Arm
  scenario: string
  category: string
  split: string
  fingerprint: string
  image: string
  baseline: string
  controls: string[]
  baselineFailures: string[]
  provider: string
  model: string
  ok: boolean
  calls: number
  reported: number
  priced: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  estimatedUsd: number | null
  assessments: { hash: string; passed: string[]; failed: string[]; calls: number; changed: number }[]
  firstCandidateMs: number | null
  elapsedMs: number
  toolStats: ReturnType<typeof summarizeTools> | null
  folds: number
  approvals: unknown[]
  trace: string[]
  stage: string
  pause: string
  blocked: string
  policy?: { mode: string; strategy: string; escalation?: { step: number; reason: string } }
}
function count(n: unknown) {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
}
const digest = (s: string) => /^[0-9a-f]{64}$/.test(s)
export function validateRows(rows: Trial[], requireComplete = true) {
  const ordered = schedule(),
    seen = new Set<number>(),
    byCase = new Map<string, Trial>()
  if (requireComplete) assert.equal(rows.length, ordered.length)
  for (const r of rows) {
    const plan = ordered[r.index]
    assert(plan && count(r.index) && !seen.has(r.index), 'Unknown or duplicate trial')
    seen.add(r.index)
    assert(
      r.scenario === plan.id &&
        r.arm === plan.arm &&
        r.split === plan.split &&
        r.category === plan.category &&
        r.fingerprint === plan.fingerprint &&
        r.provider === 'deepseek' &&
        r.model === 'deepseek-flash',
      'Trial differs from schedule',
    )
    assert(r.image === rows[0]?.image && /^node@sha256:[0-9a-f]{64}$/.test(r.image) && digest(r.baseline))
    assert(
      r.controls.length > 0 && r.baselineFailures.length > 0 && r.baselineFailures.every((k) => r.controls.includes(k)),
    )
    const first = byCase.get(r.scenario)
    if (first) {
      assert.equal(r.baseline, first.baseline)
      assert.deepEqual(r.controls, first.controls)
      assert.deepEqual(r.baselineFailures, first.baselineFailures)
    } else byCase.set(r.scenario, r)
    assert(
      [r.calls, r.reported, r.priced, r.inputTokens, r.outputTokens, r.cacheReadTokens, r.elapsedMs, r.folds].every(
        count,
      ),
    )
    assert(r.cacheReadTokens <= r.inputTokens && r.calls <= 18 && r.priced <= r.reported && r.reported <= r.calls)
    if (r.priced === r.calls)
      assert(typeof r.estimatedUsd === 'number' && Number.isFinite(r.estimatedUsd) && r.estimatedUsd >= 0)
    else assert(r.estimatedUsd === null)
    assert(r.approvals.length === 0 && r.assessments.length <= 2)
    for (const a of r.assessments) {
      assert(digest(a.hash) && count(a.changed) && a.changed > 0 && count(a.calls) && a.calls <= r.calls)
      assert.deepEqual([...a.passed, ...a.failed].sort(), [...r.controls].sort())
    }
    if (r.assessments.length === 2) assert(r.assessments[0]!.failed.length > 0)
    assert(r.firstCandidateMs === null || count(r.firstCandidateMs))
    if (r.ok) assert(r.calls > 0 && r.calls === r.reported && r.assessments.at(-1)?.failed.length === 0)
  }
}
const median = (values: (number | null)[]) => {
  const sorted = values.filter((n): n is number => n !== null).sort((a, b) => a - b)
  if (!sorted.length) return null
  return (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2
}
const ratio = (value: number, denominator: number) => (denominator ? Number((value / denominator).toFixed(9)) : null)
export function score(rows: Trial[]) {
  const n = (match: (r: Trial) => boolean) => rows.filter(match).length
  const sum = (get: (r: Trial) => number) => rows.reduce((s, r) => s + get(r), 0)
  const passed = n((r) => r.ok)
  const unknownUsageTrials = n((r) => r.calls !== r.reported),
    unknownCostTrials = n((r) => r.estimatedUsd === null)
  const input = sum((r) => r.inputTokens),
    output = sum((r) => r.outputTokens),
    cache = sum((r) => r.cacheReadTokens)
  const observedUsd = Number(sum((r) => r.estimatedUsd ?? 0).toFixed(10))
  const observed = sum((r) => r.toolStats?.observed ?? 0),
    errors = sum((r) => r.toolStats?.failed ?? 0)
  const duplicateReads = sum((r) => r.toolStats?.duplicateReads ?? 0),
    unknownTools = sum((r) => r.toolStats?.unknown ?? 0)
  const writes = rows.map((r) => r.toolStats?.firstWriteMs ?? null),
    candidates = rows.map((r) => r.firstCandidateMs)
  return {
    trials: rows.length,
    pass1: n((r) => r.assessments[0]?.failed.length === 0 && r.reported === r.calls && r.calls > 0),
    passed,
    failedFirst: n((r) => Boolean(r.assessments[0]?.failed.length)),
    repairs: n((r) => r.assessments.length === 2),
    recovered: n((r) => r.ok && r.assessments.length === 2),
    regressed: n(
      (r) => r.assessments.length === 2 && r.assessments[1]!.failed.length > r.assessments[0]!.failed.length,
    ),
    wrongLast: n((r) => Boolean(r.assessments.at(-1)?.failed.length)),
    noCandidate: n((r) => r.assessments.length === 0),
    wrongDeliveryRate: null,
    calls: sum((r) => r.calls),
    observedInput: input,
    observedOutput: output,
    observedCached: cache,
    unknownUsageTrials,
    unknownCostTrials,
    cacheRate: unknownCostTrials ? null : ratio(cache, input),
    estimatedUsdFromPricedTrials: observedUsd,
    estimatedUsdPerSuccess: unknownCostTrials ? null : ratio(observedUsd, passed),
    tokensPerSuccess: unknownUsageTrials ? null : ratio(input + output, passed),
    elapsedMedianMs: median(rows.map((r) => r.elapsedMs)),
    firstCandidateObserved: candidates.filter((x) => x !== null).length,
    firstCandidateMedianMs: median(candidates),
    firstWriteObserved: writes.filter((x) => x !== null).length,
    firstWriteMedianMs: median(writes),
    observedTools: observed,
    errors,
    duplicateReads,
    unknownTools,
    ineffectiveRate: ratio(errors + duplicateReads, observed - unknownTools),
    escalations: n((r) => Boolean(r.policy?.escalation)),
    folds: sum((r) => r.folds),
    contextLossRate: null,
  }
}

export function panel(rows: Trial[]) {
  validateRows(rows)
  const byArm = (selected: Trial[]) =>
    Object.fromEntries(arms.map((arm) => [arm, score(selected.filter((row) => row.arm === arm))]))
  return {
    all: byArm(rows),
    development: byArm(rows.filter((r) => r.split === 'development')),
    holdout: byArm(rows.filter((r) => r.split === 'holdout')),
    byCategory: Object.fromEntries(
      [...new Set(rows.map((r) => r.category))].map((category) => [
        category,
        Object.fromEntries(
          arms.map((arm) => {
            const stats = score(rows.filter((r) => r.category === category && r.arm === arm))
            return [arm, [stats.pass1, stats.passed, stats.trials]]
          }),
        ),
      ]),
    ),
    failed: rows
      .filter((r) => !r.ok)
      .map((r) => ({
        index: r.index,
        arm: r.arm,
        id: r.scenario,
        stage: r.stage,
        blocked: r.blocked || r.pause || null,
        lastFailed: r.assessments.at(-1)?.failed ?? null,
      })),
  }
}
