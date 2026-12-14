// Review the published observations offline. This can check consistency and
// provenance, not recreate model responses or authenticate a provider invoice.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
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
function checkedActivity(row, a) {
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
    return v.repairs
  } else requireMatch(a.verification === null && a.timing === null, 'OpenCode activity')
  return 0
}

// The local follow-up is a known-task diagnostic. Compare the observed
// prefix to the original order, including the unchanged Native control.
// Only the first group has comparable per-tool timing across these engines.
export function verifyLocalRepeat({ source, plan, observations, activity, interruption }) {
  const { operatorTemplate, ...controls } = plan.controls
  const settings = [
    'model',
    'provider',
    'gguf',
    'settings',
    'temperature',
    'randomSeed',
    'seedMapDigest',
    'opencodeVersion',
    'opencodeHash',
    'serverHash',
    'limits',
    'poolDigest',
    'releaseDigest',
    'publicDigest',
    'briefsDigest',
    'schedule',
  ]
  requireMatch(
    plan.closure === 1 &&
      plan.provider === 'loopback' &&
      plan.maxCny === 0 &&
      hash(source.frozenDigest) &&
      plan.followup?.source === source.frozenDigest &&
      hash(plan.frozenDigest) &&
      plan.frozenDigest === activity.plan &&
      source.newSha === plan.oldSha &&
      plan.oldSha === operatorTemplate &&
      isDeepStrictEqual(source.controls, controls) &&
      settings.every((key) => source[key] !== undefined && isDeepStrictEqual(source[key], plan[key])),
    'local repeat inputs',
  )
  const limit = plan.followup.until
  const observed = observations.length
  requireMatch(
    count(limit) && limit > 0 && limit <= plan.schedule.length && observed <= limit,
    'local repeat size',
  )
  const interrupted = observed < limit ? 1 : 0
  const unstarted = limit - observed - interrupted
  if (interrupted) {
    const item = plan.schedule[observed],
      stop = interruption
    // A failed startup without a ledger has no trial receipt. It must not
    // enter the measured rows, nor be replaced by a later successful run.
    requireMatch(
      stop?.plan === plan.frozenDigest &&
        stop.index === observed &&
        stop.scopeId === item.scopeId &&
        item.engine === 'opencode' &&
        stop.status === 'environment_startup_timeout' &&
        count(stop.durationMs) &&
        stop.durationMs > 0 &&
        stop.reportedCalls === 0 &&
        stop.closed === false &&
        stop.ledgerPresent === false &&
        stop.unstarted === unstarted &&
        [stop.startedDigest, stop.trialDigest, stop.eventsDigest, stop.operatorDigest].every(hash) &&
        !observations.some((row) => row.trialDigest === stop.trialDigest),
      'interrupted local trial',
    )
  } else requireMatch(interruption === undefined, 'unexpected interruption')
  const seen = new Set()
  let timed = 0,
    repairs = 0,
    written = 0
  for (const [i, row] of observations.entries()) {
    const { scopeId, engine } = plan.schedule[i]
    requireMatch(
      !seen.has(scopeId) &&
        row.scopeId === scopeId &&
        row.engine === engine &&
        row.attempt === 'first' &&
        hash(row.trialDigest) &&
        row.seal.when === 'trial_closed',
      'local repeat order',
    )
    seen.add(scopeId)
    if (!scopeId.startsWith('repo-')) continue
    const a = activity.rows[timed++]
    requireMatch(
      a?.scopeId === scopeId &&
        !('transport' in a) &&
        a.trialDigest === row.trialDigest &&
        windowValid(a.firstWrite, row.durationMs),
      'local timing',
    )
    repairs += checkedActivity(row, a)
    if (row.engine === 'native-v3') {
      const input = a.timing.authorInput
      requireMatch(
        input &&
          count(input.bytes) &&
          count(input.expandedBytes) &&
          count(input.references) &&
          count(input.referencedCalls) &&
          input.referencedCalls <= a.timing.authorCalls &&
          input.referencedCalls <= input.references &&
          input.references <= 6 * input.referencedCalls &&
          (a.timing.authorCalls === 0) === (input.bytes === 0) &&
          (input.references === 0 ? input.bytes === input.expandedBytes : input.bytes < input.expandedBytes) &&
          (scopeId.endsWith('/new') || input.references === 0),
        'author input sizes',
      )
    }
    if (a.firstWrite) written++
  }
  requireMatch(timed === activity.rows.length, 'extra timing')
  return { observed, timed, firstWrites: written, repairs, interrupted, unstarted }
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
    repairs += checkedActivity(row, a)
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

// A private draft and a delivery with added tests answer different questions.
// Check their bindings and the recorded source-only runs without rescoring either.
export function sourceOnlyReplay({ plan, observations, replay, draftOnly = false }) {
  // Bind the trial, source and all report hashes to the original export.
  // This detects mixed runs, not deliberate replacement of the whole record.
  const { receipt, ...original } = replay
  requireMatch(receipt === sha(JSON.stringify(original, null, 2) + '\n'), 'source replay receipt')
  const typed = (result) =>
    result.code === 0 && result.signal === null && result.timedOut === false && hash(result.digest)
  const passed = (result, expected) =>
    result.code === 0 &&
    result.total === expected &&
    result.green === expected &&
    result.red === 0 &&
    hash(result.reportDigest)
  requireMatch(
    replay.digest === plan.frozenDigest &&
      replay.id === 'repo-09' &&
      typed(replay.baseline) &&
      replay.rows.length === (draftOnly ? 1 : 2),
    'source replay',
  )
  const variants = ['new', 'opencode']
  for (const [index, row] of replay.rows.entries()) {
    const variant = variants[index],
      draft = variant === 'new'
    const source = observations.find((item) => item.scopeId === row.scopeId)
    const patch = draft ? source?.diagnostic : source?.files
    requireMatch(
      source?.scopeId === replay.id + '/' + variant &&
        source.trialDigest === row.trialDigest &&
        row.patchDigest === (draft ? patch.patchDigest : source.patchDigest) &&
        patch.production === 1 &&
        isDeepStrictEqual(patch.productionPaths, ['apps/api/src/server-request.ts']) &&
        source.requiresTest &&
        !source.prReady &&
        !source.effectiveTests &&
        hash(row.source) &&
        typed(row.typecheck),
      'source replay binding',
    )
    if (draft) {
      requireMatch(
        source.files.production === 0 &&
          !source.independentPassed &&
          patch.matchesDelivery === false &&
          patch.newTests.length === 0 &&
          source.seal.candidateView.visibleChanges === 1 &&
          passed(row.publicCheck, source.publicExpected) &&
          passed(row.independent, source.expected),
        'private draft',
      )
    } else {
      requireMatch(
        source.publicPassed &&
          source.independentPassed &&
          patch.newTests.length === 1 &&
          row.failedByTypeError === 4 &&
          row.typeErrorsInAddedTests === 4,
        'test diagnostics',
      )
    }
  }
  return {
    taskId: replay.id,
    replayed: replay.rows.length,
    typed: replay.rows.filter((r) => typed(r.typecheck)).length,
  }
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
  const originalLocal = readJson(join(data, 'plan.json'))
  for (const [name, relative] of [
    ['local', 'recheck'],
    ['targeted', 'recheck/targeted'],
  ]) {
    const root = join(folder, relative)
    const summary = replayArchive(repository, data, root)
    const read = (file) => readJson(join(root, file + '.json'))
    const result = verifyLocalRepeat({
      source: originalLocal,
      plan: read('plan'),
      observations: [...read('holdout').rows, ...read('historical').rows],
      activity: read('activity'),
      ...(name === 'local' ? { interruption: read('interruption') } : {}),
    })
    requireMatch(!summary.releaseReady && summary.observed === result.observed, 'local diagnostic')
    summaries[name] = result
    summaries[name === 'local' ? 'sourceOnly' : 'targetedSourceOnly'] = sourceOnlyReplay({
      plan: read('plan'),
      observations: read('holdout').rows,
      replay: read('source-only'),
      draftOnly: name === 'targeted',
    })
  }
  const studio = studioSummary(readJson(join(folder, 'studio', 'observations.json')), repository)
  return { controls, ...summaries, studio }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(checkPublications(fileURLToPath(new URL('../../', import.meta.url))), null, 2))
}
