// Read only local receipts from the harness. Never export review file names,
// raw code, prompts, replies, or test source. Docker is required for scoring.
import assert from 'node:assert/strict'
import { readFile, lstat } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { validateFrozenIndependentChecks } from '../../apps/desktop/electron/native-coding-independent-verification.ts'
import { studioControls } from './controls.ts'
import { studioIssues } from './catalog.ts'
import { measurePrivateSnapshots } from './evidence.ts'
import { digestExecutionJson } from '../../packages/shared/src/execution-job.ts'

const wave = process.argv[2]
assert(wave === 'original' || wave === 'preflight' || wave === 'compact' || wave === 'coverage')
const seen = new Set<number>()
const digest = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
function count(n: unknown) {
  assert(typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)
  return n
}
async function fingerprint(files: Record<string, string>) {
  return digestExecutionJson(
    await Promise.all(
      Object.keys(files)
        .sort()
        .map(async (name) => [name, await digestExecutionJson(files[name])]),
    ),
  )
}
async function local(id: string, name: 'checks.txt' | 'candidate.txt') {
  assert(/^devflow-studio-review-[a-zA-Z0-9]{6}$/.test(id))
  const dir = join(tmpdir(), id)
  const f = join(dir, name)
  const file = await lstat(f)
  assert((await lstat(dir)).isDirectory() && file.isFile() && file.size < 1048576)
  return readFile(f, 'utf8')
}

for await (const line of createInterface({ input: process.stdin })) {
  const raw = JSON.parse(line)
  const { issue, stage, model, provider, arm, image, ok } = raw
  assert(!seen.has(issue) && studioIssues().includes(issue))
  seen.add(issue)
  const { task, baseline, reviewed, mutants } = await studioControls(issue)
  const controls = task.studio!.checks.map(([label]) => label)
  assert.deepEqual(raw.controls, controls)
  const safeList = (values: unknown): string[] => {
    assert(Array.isArray(values) && values.every((v) => controls.includes(v)))
    return values
  }
  assert(
    image === process.env.DEVFLOW_ACCEPTANCE_IMAGE &&
      provider === 'deepseek' &&
      model === 'deepseek-flash' &&
      arm === 'auto',
  )
  assert(raw.baseline === (await fingerprint(baseline)) && ['scope:paused', 'scope:review', 'judge'].includes(stage))
  const rounds = []
  let before = baseline
  assert(
    [0, 1, 2].includes(raw.assessments.length) &&
      raw.assessments.length === raw.reviewCopies.length &&
      raw.assessments.length === raw.privateChecks.length,
  )
  for (const [i, round] of raw.assessments.entries()) {
    const id = raw.reviewCopies[i]
    const candidate = await local(id, 'candidate.txt')
    const after = { ...baseline, [task.allowed[0]!]: candidate }
    assert(digest(round.hash) && round.hash === (await fingerprint(after)))
    const check = raw.privateChecks[i]
    assert(
      digest(check.digest) &&
        ['failed', 'passed', 'invalid'].includes(check.baseline) &&
        ['failed', 'passed', 'invalid'].includes(check.candidate),
    )
    // The earliest four trials predate persistence of test source. Their original
    // receipts retain digests and outcomes, but replay is impossible.
    if (wave === 'original' && [317, 315, 318, 321].includes(issue)) {
      rounds.push({
        hash: round.hash,
        passed: safeList(round.passed),
        failed: safeList(round.failed),
        calls: count(round.calls),
        plan: check.digest,
        checks: count(check.count),
        baseline: check.baseline,
        candidate: check.candidate,
        reviewed: null,
        probes: [],
      })
      before = after
      continue
    }
    const plan = validateFrozenIndependentChecks(JSON.parse(await local(id, 'checks.txt')))
    assert(check.digest === plan.digest && !plan.adapter && !!plan.nodeBaseline === (wave !== 'original'))
    const [original, result, reference, ...probes] = await measurePrivateSnapshots(
      plan,
      [before, after, reviewed, ...mutants.map((m) => m.files)],
      image,
    )
    before = after
    assert(original && result && reference && probes.length === mutants.length)
    assert.equal(result.status, check.candidate, 'Unexpected candidate status for ' + issue + ' ' + i)
    assert.equal(
      original.status,
      check.baseline,
      'Unexpected baseline status for ' + issue + ' ' + i + ' ' + JSON.stringify(original),
    )
    rounds.push({
      hash: round.hash,
      passed: safeList(round.passed),
      failed: safeList(round.failed),
      calls: count(round.calls),
      plan: plan.digest,
      checks: plan.checks.length,
      baseline: original.status,
      candidate: check.candidate,
      reviewed: reference.status,
      probes: probes.map((p, j) => ({ label: mutants[j]!.label, status: p.status })),
    })
  }
  const preflight = (raw.baselinePreflight ?? []).map((r: { status: string; fail: number; pass: number }) => {
    assert(['valid', 'invalid'].includes(r.status))
    return { status: r.status, fail: count(r.fail), pass: count(r.pass) }
  })
  assert(
    typeof ok === 'boolean' &&
      ok === (rounds.at(-1)?.failed.length === 0 && raw.reported === raw.calls) &&
      (rounds.length ? !!preflight.length === (wave !== 'original') : stage !== 'judge'),
  )
  const { estimatedUsd } = raw
  assert(
    (raw.priced === raw.calls && typeof estimatedUsd === 'number' && estimatedUsd >= 0) ||
      (raw.priced < raw.calls && estimatedUsd === null),
  )
  console.log(
    JSON.stringify({
      wave,
      issue,
      arm,
      provider,
      model,
      stage,
      ok,
      image,
      baseline: raw.baseline,
      baselineFailures: safeList(raw.baselineFailures),
      preflight,
      ...((wave === 'compact' || wave === 'coverage') && {
        invalidCoverage: count(
          raw.planCoverage.filter(
            (r: { required: number; submitted: number; unknown: number; extraFields: boolean }) =>
              r.required !== r.submitted || r.unknown > 0 || r.extraFields,
          ).length,
        ),
      }),
      rounds,
      ...Object.fromEntries(
        [
          'calls',
          'reported',
          'priced',
          'inputTokens',
          'cacheReadTokens',
          'outputTokens',
          'acceptanceCalls',
          'implementationCalls',
          'elapsedMs',
        ].map((k) => [k, count(raw[k])]),
      ),
      estimatedUsd,
    }),
  )
}
assert(seen.size === studioIssues().length)
