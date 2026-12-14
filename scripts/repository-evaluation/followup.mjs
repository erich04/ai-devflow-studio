// Review the published observations offline. This can check consistency and
// provenance, not recreate model responses or authenticate a provider invoice.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { replayArchive, rebuildPlan, checkPreflight } from './replay.mjs'
import { readJson, sha, fileSha, diagnosticSchedule } from './study.mjs'
import { assessFiles, classify, reproducedAssertion } from './judge.mjs'
import { summarizeControls } from './control-compatibility.mjs'

const original = 'docs/validation/2026-12-13-repository-evaluation'
const experience = 'docs/validation/2026-12-13-harness-experience'
const count = (n) => Number.isSafeInteger(n) && n >= 0
const hash = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/u.test(s)
function requireMatch(condition, where) {
  if (!condition) throw Error('Follow-up evidence mismatch at ' + where)
}

function checkCorrection(plan, observations, scoring) {
  const file = readFileSync(new URL('./suite.mjs', import.meta.url), 'utf8')
  const edit = "return await invoke('', ['typecheck'])"
  requireMatch(
    scoring.source === plan.frozenDigest &&
      scoring.attempt === 'typecheck-lifetime' &&
      scoring.change === edit &&
      file.split(edit).length === 2 &&
      sha(file) === scoring.correctedSuite &&
      sha(file.replace(edit, edit.replace('await ', ''))) === scoring.originalSuite &&
      plan.runner['suite.mjs'] === scoring.originalSuite,
    'scoring change',
  )
  const receipts = new Map(observations.map((o) => [o.scopeId, o.seal.gradeDigest]))
  const compared = new Set()
  for (const row of scoring.matchedDecisions) {
    requireMatch(
      !compared.has(row.id) && hash(row.previous) && hash(row.corrected) && receipts.get(row.id) === row.corrected,
      'prior result',
    )
    compared.add(row.id)
  }
  for (const row of scoring.interrupted) {
    requireMatch(
      receipts.has(row.id) &&
        !compared.has(row.id) &&
        row.stage === 'typecheck' &&
        row.error === 'ENOTEMPTY' &&
        hash(row.typesLog),
      'prior interruption',
    )
  }
  // The single-task remedy went directly through the repaired grader.
  if (!plan.followup.singleScope)
    requireMatch(compared.size === 9 && scoring.interrupted.length === 3, 'prior attempts')
}

function windowValid(window, duration) {
  return (
    window === null ||
    (count(window.lowerMs) &&
      window.lowerMs <= duration &&
      (window.upperMs === null ||
        (count(window.upperMs) && window.upperMs >= window.lowerMs && window.upperMs <= duration)))
  )
}
export function verifyFollowup({ plan, observations, activity, scoring }) {
  const scope = diagnosticSchedule(plan)
  requireMatch(
    hash(plan.frozenDigest) &&
      plan.frozenDigest === activity.plan &&
      scope.length === observations.length &&
      activity.rows.length === scope.length &&
      scope.length > 0,
    'scheduled positions',
  )
  checkCorrection(plan, observations, scoring)
  let requests = 0,
    repairs = 0
  for (const [i, row] of observations.entries()) {
    const a = activity.rows[i],
      id = scope[i].scopeId,
      t = a.transport
    requireMatch(
      row.scopeId === id &&
        a.scopeId === id &&
        row.attempt === scoring.attempt &&
        hash(a.trialDigest) &&
        a.trialDigest === row.trialDigest &&
        row.seal.when === 'trial_closed',
      id,
    )
    requireMatch(
      count(t.checked) &&
        t.checked === row.calls &&
        [t.bytes, t.masked, t.withheld].every(count) &&
        windowValid(a.firstWrite, row.durationMs),
      'transmission or edit',
    )
    requests += t.checked
    if (row.engine === 'native-v3') {
      const v = a.verification,
        h = a.timing
      requireMatch(
        count(v.repairs) &&
          count(v.failures) &&
          v.repairs <= v.failures &&
          count(h.authorCalls) &&
          count(h.completeAuthorCalls) &&
          h.completeAuthorCalls <= h.authorCalls &&
          h.authorCalls <= row.calls &&
          count(h.overlappingCodingMs) &&
          count(h.authorRequestMs) &&
          h.overlappingCodingMs <= h.authorRequestMs &&
          (h.firstOfferMs === null || (count(h.firstOfferMs) && h.firstOfferMs <= row.durationMs)),
        'Native activity',
      )
      repairs += v.repairs
    } else requireMatch(a.verification === null && a.timing === null, 'OpenCode activity')
  }
  return { observed: scope.length, requests, repairs, prReady: observations.filter((o) => o.prReady).length }
}
export function verifyPublicControls(repository, result) {
  const data = join(repository, original)
  const publication = readJson(join(data, 'plan.json'))
  const plan = rebuildPlan(repository, data, publication)
  const publicRuns = readJson(join(data, 'preflight.json'))
  checkPreflight(plan, publicRuns)
  requireMatch(
    publication.frozenDigest === result.plan &&
      result.script === fileSha(new URL('./control-compatibility.mjs', import.meta.url)),
    'control plan',
  )
  const ids = plan.tasks.map((t) => t.id)
  for (const [i, row] of result.rows.entries()) {
    const task = plan.tasks[i]
    requireMatch(
      task?.baseSha === row.baseSha &&
        task.referenceSha === row.referenceSha &&
        sha(task.testCommand) === row.commandDigest &&
        row.expected === publicRuns.rows[i].offline.at(-1).total,
      'public control ' + row.id,
    )
  }
  const holdout = summarizeControls(ids.slice(0, 10), result.rows.slice(0, 10))
  const historical = summarizeControls(ids.slice(10), result.rows.slice(10))
  requireMatch(
    isDeepStrictEqual(result.holdout, holdout) && isDeepStrictEqual(result.historical, historical),
    'control totals',
  )
  return { holdout, historical }
}
// Use the original grader, even when the added review would reject its decision.
function passedStudio(base, { changes, checks, seal }, claimed) {
  requireMatch(hash(seal), 'Studio grade')
  const { before, after, independent, types, counts } = checks
  if (!independent) return false
  const files = assessFiles(changes)
  const result = classify({
    claimedCompleted: claimed,
    files,
    independent,
    expected: base.total,
    publicCheck: checks.public,
    publicExpected: 15,
    typecheck: types,
    before,
    after,
  })
  requireMatch(checks.effective === result.effectiveTests, 'regression proof')
  if (checks.sameTests) {
    const pairs = Object.values(counts)
    const sum = (i) => pairs.reduce((n, v) => n + v[i], 0)
    requireMatch(
      base.caseDigest === independent.caseDigest && independent.total === sum(1) && independent.green === sum(0),
      'independent checks',
    )
  }
  return !!(
    checks.sameTests &&
    result.prReady &&
    changes.length === 3 &&
    files.production === 2 &&
    files.newTests.length === 1
  )
}

// Resolve the actual Git blobs. The reviewed revision can change the content
// of the delivery, but it must keep the same file set relative to the base.
// Refuse shallow archives instead of treating self-reported hashes as proof.
function checkStudioPatch(repository, base, changes, integrated) {
  const { delivered, reviewed } = integrated
  const git = (...args) => execFileSync('git', args, { cwd: repository, stdio: ['ignore', 'pipe', 'pipe'] })
  const parent = (ref) =>
    git('rev-parse', '--verify', ref + '^')
      .toString()
      .trim()
  requireMatch(
    [base, delivered, reviewed].every((id) => typeof id === 'string' && /^[a-f0-9]{40}$/u.test(id)) &&
      parent(reviewed) === delivered &&
      delivered !== base,
    'Studio commits',
  )
  const original = parent(delivered)
  const names = (from, to) =>
    git('diff', '--name-only', '--no-renames', '-z', from, to, '--').toString().split('\0').filter(Boolean).sort()
  const paths = changes.map((c) => c.path).sort()
  requireMatch(
    new Set(paths).size === 3 &&
      paths.length === 3 &&
      isDeepStrictEqual(names(original, delivered), paths) &&
      isDeepStrictEqual(names(original, reviewed), paths) &&
      isDeepStrictEqual(integrated.changes.map((c) => c.path).sort(), paths),
    'Studio paths',
  )
  const hashAt = (commit, path) =>
    git('ls-tree', '-z', commit, '--', path).length ? sha(git('cat-file', 'blob', commit + ':' + path)) : null
  for (const c of changes) {
    const after = integrated.changes.find((x) => x.path === c.path)
    requireMatch(
      /^(?:apps\/desktop\/electron|packages\/shared\/src)\/[\w./-]+\.ts$/u.test(c.path) &&
        c.kind === after.kind &&
        c.before === after.before &&
        c.before === hashAt(base, c.path) &&
        c.before === hashAt(original, c.path) &&
        hash(c.after) &&
        hash(after.after) &&
        c.after === hashAt(delivered, c.path) &&
        after.after === hashAt(reviewed, c.path),
      'Studio file identities',
    )
  }
}

export function studioSummary(
  { rows, base, review, integrated, totals, ceilingCny, commit },
  repository = process.cwd(),
) {
  requireMatch(reproducedAssertion(base) && base.total === 27 && review.baseline.green === 4, 'original Studio')
  const ids = new Set()
  let cny = 0,
    reservedCny = 0,
    requests = 0,
    interrupted = 0,
    technical = 0,
    reviewedDelivery = false
  for (const row of rows) {
    const { calls, activity, charge, grade, host } = row
    requireMatch(
      hash(row.plan) &&
        !ids.has(row.plan) &&
        hash(row.receipt) &&
        count(calls) &&
        calls === activity.transport.checked,
      'Studio trial',
    )
    ids.add(row.plan)
    requireMatch(
      charge.accountedCny >= 0 &&
        charge.accountedCny <= ceilingCny &&
        Math.abs(charge.accountedCny - charge.knownCostCny - charge.reservedCny) < 1e-8,
      'cost',
    )
    cny += charge.accountedCny
    reservedCny += charge.reservedCny
    requests += calls
    if (row.status === 'interrupted') {
      requireMatch(grade === null && !row.technicalCompletion, 'interruption')
      interrupted++
      continue
    }
    const passed = passedStudio(base, grade, row.claimed && grade.delivered && grade.tested === 'delivery')
    requireMatch(row.technicalCompletion === passed, 'predeclared checks')
    if (row.strict && passed)
      requireMatch(
        host?.runs === 4 &&
          host.controls === 15 &&
          host.newTests === grade.checks.after.total &&
          host.failedBefore === grade.checks.before.red,
        'four runs',
      )
    if (row.correctedTest)
      requireMatch(row.originalMissingCall && row.submissions > 1 && host?.runs === 4, 'test repair')
    if (passed) technical++
    if (integrated?.from === row.label) {
      requireMatch(
        !reviewedDelivery &&
          passed &&
          row.human === 0 &&
          grade.same &&
          row.review?.green === 4 &&
          row.review.total === 4,
        'selected delivery',
      )
      requireMatch(passedStudio(base, integrated, true), 'reviewed patch')
      checkStudioPatch(repository, commit, grade.changes, integrated)
      reviewedDelivery = true
    }
  }
  requireMatch(
    requests === totals.requests &&
      Math.abs(cny - totals.cny) < 1e-8 &&
      Math.abs(reservedCny - totals.reservedCny) < 1e-8,
    'Studio totals',
  )
  requireMatch(reviewedDelivery, 'missing reviewed Studio change')
  return { requests, technical, interrupted, reviewedDelivery }
}

export function checkPublications(repository) {
  const data = join(repository, original),
    folder = join(repository, experience)
  const controls = verifyPublicControls(repository, readJson(join(folder, 'control-compatibility.json')))
  const summaries = {}
  let parent = readJson(join(data, 'paid/plan.json')).frozenDigest
  for (const name of ['deepseek', 'remedy']) {
    const root = join(folder, name),
      read = (file) => readJson(join(root, file + '.json'))
    const plan = read('plan')
    requireMatch(plan.followup.parent === parent, 'study order')
    const summary = replayArchive(repository, data, root)
    const results = verifyFollowup({
      plan,
      observations: read('holdout').rows,
      activity: read('activity'),
      scoring: read('scoring'),
    })
    requireMatch(!summary.releaseReady && summary.observed === results.observed, 'diagnostic scope')
    summaries[name] = results
    parent = plan.frozenDigest
  }
  const recheck = join(folder, 'recheck')
  if (existsSync(join(recheck, 'plan.json'))) {
    const summary = replayArchive(repository, data, recheck)
    requireMatch(!summary.releaseReady, 'local diagnostic')
    summaries.local = { observed: summary.observed }
  }
  const studio = studioSummary(readJson(join(folder, 'studio', 'observations.json')), repository)
  return { controls, ...summaries, studio }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(checkPublications(fileURLToPath(new URL('../../', import.meta.url))), null, 2))
}
