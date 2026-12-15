/** Recompute one archived Flash study without a model, credentials, Git or network.
 * Pins catch accidental archive edits. They do not authenticate the original runs. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const inputs = {
  native: [
    'native-runtime-contracts/flash.json',
    '4a28348fd3d3eac70e08ef7abceca69943a0c9f1fc0db4e325871ee4499a4ad7',
  ],
  open: ['opencode-metering/comparison.json', '136eca0964ae8fc4841d1e7875554af6080e5537de57fcb1933cce8e7d443432'],
  retry: [
    'native-author-recovery/recovery.json',
    '01de31a11389e4a0ded98d0da02ed9c430f48ea33ba0361bef5c95b01dd63c04',
  ],
  task: [
    'native-deferred-failures/comparison.json',
    '08e9e9e4643160642a7b3e2873345ff63579ee79450f160c67bce89091d93689',
  ],
  pair: [
    'native-coding-output/diagnostics.json',
    'bfdf2ea855e8edeaef85bd2126a6a0b07c820da68879d8d0cf49817050b5b76e',
  ],
  final: ['native-original-api/baseline.json', 'fff67a47d434e1679830c2ef594d3fbac28f9cef1de4f82d91d8c83794fb7f60'],
}

export function readFlash(root) {
  return Object.fromEntries(
    Object.entries(inputs).map(([key, [name, hash]]) => {
      const data = readFileSync(join(root, 'docs/validation/2026-12-15-' + name))
      assert.equal(createHash('sha256').update(data).digest('hex'), hash, 'Changed Flash archive: ' + name)
      return [key, JSON.parse(data.toString('utf8'))]
    }),
  )
}
const alias = 'deepseek-flash'
const sum = (rows, f) => rows.reduce((total, r) => total + f(r), 0)
const round = (x) => Number(x.toFixed(8))
function unique(rows, expected, key = 'id') {
  const index = new Map(rows.map((row) => [row[key], row]))
  assert.deepEqual([...index.keys()].sort(), [...expected].sort())
  assert.equal(rows.length, index.size)
  return expected.map((id) => index.get(id))
}

// Peak CNY per million tokens in the archived protocol, not today's invoice.
function price([hit, miss, out]) {
  for (const n of [hit, miss, out]) assert(Number.isSafeInteger(n) && n >= 0)
  return round((4 * hit + 200 * miss + 800 * out) / 1e8)
}
function verifyUsage(records, count, total) {
  assert.equal(records.length, count)
  assert(count > 0 && count <= 32)
  const actual = sum(records, (r) => {
    assert(Math.abs(price(r.usage) - r.peakCny) < 1e-12)
    return r.peakCny
  })
  assert.equal(round(actual), total)
}

function sameTask(a, b) {
  for (const key of [
    'trackedFiles',
    'inputTree',
    'testCommand',
    'taskSha256',
    'publicTestSha256',
    'externalSha256',
    'callerCheckSha256',
  ])
    assert.deepEqual(a[key], b[key])
}
const suite = (r) => r.selectionSha256 ?? r.suiteSha256 ?? r.suite
function check(r) {
  assert.match(suite(r), /^[a-f0-9]{64}$/u)
  assert(
    Number.isSafeInteger(r.total) &&
      r.total > 0 &&
      Number.isSafeInteger(r.passed) &&
      r.passed >= 0 &&
      r.passed <= r.total,
  )
  const ok = r.passed === r.total
  if (r.selectionSha256) {
    assert(r.clean === true && r.allPass === ok && r.failed === r.total - r.passed)
  }
  if (r.suiteSha256) {
    assert(r.complete === true && r.passedAll === ok)
  }
  if ('complete' in r && r.suite) assert.equal(r.complete, ok)
  return ok
}
function combined(tests, published, held) {
  check(published)
  check(held)
  assert.equal(tests.total, published.total + held.total)
  assert.equal(tests.passed, published.passed + held.passed)
  return check(tests)
}

function behavior(b, anchor) {
  assert.equal(suite(b.combined), anchor)
  return (
    combined(b.combined, b.public, b.held ?? b.hidden) &&
    b.types === true &&
    b.caller.ok &&
    b.caller.total > 0 &&
    b.caller.passed === b.caller.total
  )
}

// The same generated suite must fail by assertion on the base twice, pass
// the draft twice and pass the reference. The mutant is a separate question.
function regression([before, after, again, original, correct], variants) {
  const valid = (r) => {
    assert.equal(suite(r), suite(before))
    assert.equal(r.total, before.total)
    return check(r)
  }
  const red = (r) => !valid(r) && (r.assertionFailuresOnly ?? r.assertions ?? r.assertionsOnly) === true
  assert.equal(before.passed, original.passed)
  const first = red(before),
    repeated = red(original)
  const effective = [after, again, correct].every(valid) && first && repeated
  const detected = variants.filter(red).length
  return {
    effective,
    failedOnOriginal: before.total - before.passed,
    detectedCounterexample: detected > 0,
    detected,
    variants: variants.length,
  }
}

function initial(row, anchor, open = false) {
  const { id, attempts: calls, upperCny: peakCny, elapsedMs } = row
  if (open) {
    verifyUsage(
      row.operations.map((x) => ({
        usage: [x.cacheHitTokens, x.cacheMissTokens, x.outputTokens],
        peakCny: x.peakCny,
      })),
      calls,
      peakCny,
    )
    assert.equal(row.manualCorrections, 0)
    assert.equal(row.heldCny, 0)
  } else {
    assert.equal(row.privateAuthor.count + row.developer.count, calls)
    assert.equal(row.unsettledCny, 0)
    if (row.dispatches)
      verifyUsage(
        row.dispatches.map((x) => ({ usage: x.count, peakCny: x.upperCny })),
        calls,
        peakCny,
      )
    else {
      assert.equal(row.cacheReadTokens + row.cacheMissTokens, row.inputTokens)
      assert.equal(price([row.cacheReadTokens, row.cacheMissTokens, row.outputTokens]), peakCny)
    }
  }
  const checks = behavior(open ? row.behavior : row.beforeApproval, anchor)
  const firstWriteMs = open ? row.firstCompletedEditMs : row.firstConfirmedWriteMs
  assert(Number.isSafeInteger(calls) && calls > 0 && calls <= 32 && peakCny <= 1.2)
  if (!open) {
    assert.equal(row.task, id[0])
    assert.equal(row.release, id[1])
  }
  const common = {
    id,
    firstWriteMs,
    elapsedMs,
    calls,
    peakCny,
    staleWriteRecovered: row.staleWriteRecovered ?? null,
  }
  const test = open ? row.regressions : row.authored
  const claim = open ? row.externalDelivery : row.approvedAndExported
  if (!test) {
    assert(!claim && !row.proof && !row.patch && firstWriteMs === null)
    return { ...common, delivered: false, detectedCounterexample: false }
  }
  const proof = open
    ? regression(
        [test.original, test.candidate, test.candidateRepeat, test.originalRepeat, test.reference],
        Object.values(test.faults),
      )
    : regression(
        [test.baseFirst, test.candidateFirst, test.candidateSecond, test.baseSecond, test.onCorrectImplementation],
        test.onCounterexample.total ? [test.onCounterexample] : Object.values(test.onCounterexample),
      )
  assert.equal(test.effective ?? test.reproducible, proof.effective)
  if (typeof test.distinguishes === 'boolean') assert.equal(test.distinguishes, proof.detectedCounterexample)
  assert(checks && claim && proof.effective && firstWriteMs > 0 && firstWriteMs <= elapsedMs)
  if (open) {
    assert(
      row.patch.applies &&
        row.patch.bytes > 0 &&
        row.hostTests.some((x) => x.status === 'passed' && x.exitCode === 0),
    )
    assert.match(row.patch.sha256, /^[a-f0-9]{64}$/)
  } else {
    const p = row.proof,
      i = row.independent
    assert(
      p.gitApplyCheck &&
        p.bytesMatch &&
        p.delivery === 'technical_completed' &&
        p.test === 'passed' &&
        p.additionalCalls === 0,
    )
    assert.match(p.patchSha256, /^[a-f0-9]{64}$/)
    assert(i.status === 'passed' && i.checked > 0 && !i.failed && !i.invalid && i.regression.runs === 4)
    assert.equal(i.regression.newTests, test.baseFirst.total)
    assert.equal(i.regression.failedBefore, proof.failedOnOriginal)
  }
  return { ...common, ...proof, delivered: true }
}

function group(engine, trials, fresh, commit, opencode) {
  assert.match(commit, /^[a-f0-9]{40}$/)
  return {
    engine,
    commit,
    ...(opencode ? { opencode } : {}),
    tasks: trials.length,
    fresh,
    delivered: trials.filter((r) => r.delivered).length,
    detectedCounterexample: trials.filter((r) => r.detectedCounterexample).length,
    calls: sum(trials, (r) => r.calls),
    peakCny: round(sum(trials, (r) => r.peakCny)),
    trials,
  }
}
function laterTask(task, pair, trial) {
  for (const record of [task, pair, trial]) {
    assert.equal(record.model, alias)
    assert.equal(record.effort, 'high')
    assert.equal(record.tree, task.tree)
    assert.equal(record.tracked, task.tracked)
    assert.equal(record.source, task.source)
    assert.equal(record.limitCny ?? record.trialLimitCny, 0.9)
    assert.equal(record.attemptLimit ?? record.callsLimit, 32)
  }
  const rates = { inputHit: 0.04, inputMiss: 2, output: 8 }
  assert.deepEqual(task.meter.pricesPerMillion, Object.values(rates))
  assert.deepEqual(pair.pricesPerMillion, rates)
  assert.deepEqual(trial.pricesPerMillion, rates)
  const actors = unique(task.actors, ['PA', 'PB', 'PO'], 'name')
  const control = actors[0].initial.scored
  function draft(s) {
    for (const k of ['public', 'held', 'external', 'integration']) {
      assert.equal(s[k].suite, control[k].suite)
      assert.equal(s[k].total, control[k].total)
    }
    const passed = combined(s.external, s.public, s.held)
    return check(s.integration) && passed && (s.types?.ok ?? s.types) === true
  }
  function generated(s) {
    const result = regression(
      [s.before, s.after, s.again, s.original, s.correct],
      [s.wrongRule, s.wrongTimeout, s.wrongWindow, s.wrongWiring],
    )
    assert.equal(result.effective, s.effective)
    assert.equal(result.detectedCounterexample, s.distinguishes)
    return result
  }
  const first = actors.map((a) => {
    const meter = task.meter.records[a.name],
      i = a.initial,
      s = i.scored
    verifyUsage(meter.entries, meter.sent, meter.peakCny)
    assert.equal(a.operatorAssists, 0)
    assert.equal(meter.admissions, meter.sent + meter.blocked.length)
    assert(meter.peakCny <= task.trialLimitCny)
    assert(i.requests > 0 && i.requests <= meter.sent)
    if (a.name !== 'PB') assert.equal(meter.sent, i.requests)
    assert.equal(round(sum(meter.entries.slice(0, i.requests), (x) => x.peakCny)), i.peakCny)
    const attempt = {
      id: a.name,
      commit: a.commit,
      ...(a.opencode ? { opencode: a.opencode } : {}),
      calls: i.requests,
      firstWriteMs: i.firstWriteMs,
      elapsedMs: i.elapsedToStatusMs,
      peakCny: i.peakCny,
    }
    const passed = draft(s)
    if (!a.patch) {
      assert(!passed && i.changes === 0 && i.firstWriteMs === null)
      return { ...attempt, delivered: false }
    }
    const tests = generated(s)
    assert.match(a.patch.sha256, /^[a-f0-9]{64}$/)
    assert(i.firstWriteMs > 0 && i.firstWriteMs <= i.elapsedToStatusMs)
    assert(
      passed &&
        a.patch.applies &&
        a.patch.bytes > 0 &&
        tests.effective &&
        i.host.some((x) => x.status === 'passed' && x.exitCode === 0),
    )
    return { ...attempt, ...tests, delivered: true }
  })
  // Meter PB includes its first five calls. Charge only the delta on continuation.
  const continued = task.continued,
    meter = task.meter.records.PB
  assert.equal(continued.requestsCumulative, meter.sent)
  assert.equal(continued.peakCnyCumulative, meter.peakCny)
  assert.equal(continued.name, first[1].id)
  assert(!continued.changes && continued.originalResultUnchanged)
  assert(continued.codingHints === 0 && continued.manualEdits === 0)
  assert.equal(round(sum(Object.values(task.meter.records), (m) => m.peakCny)), task.meter.peakCny)
  const continuation = {
    additionalCalls: meter.sent - first[1].calls,
    additionalCny: round(meter.peakCny - first[1].peakCny),
    operatorResumes: continued.resumes,
    elapsedIncludingPausesMs: continued.elapsedIncludingStopsMs,
    delivered: false,
  }

  const diagnostic = (r, s, calls, errors, id) => {
    verifyUsage(r.records, calls, r.peakCny)
    assert.equal(r.unsettledCny ?? r.reservedCny, 0)
    assert(r.delivery === false && !r.submission && !r.revisionProposed)
    const tests = generated(s)
    assert.equal(tests.failedOnOriginal, errors.typeErrors + errors.assertions)
    assert(errors.typeErrors > 0 && !tests.effective)
    assert([s.after, s.again, s.correct].every(check))
    assert.equal(r.humanHints ?? r.manualCodeHints, 0)
    assert.equal(r.manualChanges ?? r.manualEdits, 0)
    const firstWriteMs = r.firstConfirmedWriteExcludingPauseMs ?? r.firstConfirmedWriteMs
    const elapsedMs = r.elapsedExcludingPauseMs ?? r.elapsedMs
    assert(firstWriteMs > 0 && firstWriteMs <= elapsedMs && r.peakCny <= task.trialLimitCny)
    return {
      id,
      cli: r.cli,
      firstWriteMs,
      elapsedMs,
      elapsedIncludingPausesMs: r.elapsedIncludingPausesMs ?? elapsedMs,
      assertionFailures: errors.assertions,
      calls,
      peakCny: r.peakCny,
      operatorResumes: r.operatorResumes,
      draftPassed: draft(s),
      setupErrors: errors.typeErrors,
      delivered: false,
    }
  }
  const diagnostics = unique(pair.runs, ['PA', 'PB'], 'arm').map((r) =>
    diagnostic(r, r.publicAndExternal, r.paidRequests, r.baseTestFailures, r.arm),
  )
  assert.equal(
    sum(diagnostics, (r) => r.calls),
    pair.pair.paid,
  )
  assert.equal(round(sum(diagnostics, (r) => r.peakCny)), pair.pair.upperCny)
  const refused = pair.runs.filter(
    (x) => x.finalAdmission.sent === false && x.finalAdmission.pause === 'provider_not_sent',
  )
  assert.equal(refused.length, pair.pair.notSentByCli)
  assert.equal(trial.stopped, 'provider_not_sent')
  assert.equal(trial.attempted - trial.paid, 1)
  const withheld = {
    screened: sum(Object.values(task.meter.records), (x) => x.blocked.length) + pair.pair.blockedBeforeProvider,
    costAdmission: refused.length + trial.attempted - trial.paid,
  }
  diagnostics.push(
    diagnostic(
      trial,
      trial.checks,
      trial.paid,
      {
        typeErrors: trial.originalFailedTwice.typeErrorsEach,
        assertions: trial.originalFailedTwice.assertionsEach,
      },
      'last',
    ),
  )
  return { first, continuation, diagnostics, withheld }
}

export function summarizeFlash({ native, open, retry, task, pair, final }) {
  for (const protocol of [native.method, open.protocol, retry.method]) {
    assert.equal(protocol.sentModel, alias)
    assert.equal(protocol.responseAlias, alias)
    assert.equal(protocol.effort, 'high')
    assert.equal(protocol.perTrialCalls, 32)
    assert.equal(protocol.perTrialCny, 1.2)
    assert.equal(protocol.provider, 'DeepSeek')
    assert.equal(protocol.manualCorrections, 0)
    assert.equal(protocol.projectNetwork, 'none')
    assert.deepEqual(
      [protocol.cacheHitPerMillionCny, protocol.missPerMillionCny, protocol.outputPerMillionCny],
      [0.04, 2, 8],
    )
  }
  const tasks = ['H', 'T', 'G']
  const fresh = tasks.filter((id) => native.tasks[id].timing === 'fresh')
  const anchors = {}
  for (const id of tasks) {
    sameTask(native.tasks[id], open.tasks[id])
    assert.equal(open.tasks[id].originalNativeLockSha256, native.tasks[id].preRunLockSha256)
    assert.equal(open.tasks[id].timing, native.tasks[id].timing)
    anchors[id] = suite(native.trials.find((t) => t.task === id).beforeApproval.combined)
  }
  sameTask(native.tasks.G, retry.tasks.G)
  assert.deepEqual(native.versions.B, retry.versions.A)
  const nativeRows = unique(native.trials, ['HA', 'TA', 'GA', 'HB', 'TB', 'GB']).map((t) =>
    initial(t, anchors[t.id[0]]),
  )
  const oc = unique(open.runs, ['HO', 'TO', 'GO']).map((t) => initial(t, anchors[t.id[0]], true))
  const first = [
    group('Native A', nativeRows.slice(0, 3), fresh, native.versions.A.commit),
    group('Native B', nativeRows.slice(3), fresh, native.versions.B.commit),
    group('OpenCode', oc, fresh, open.build, open.protocol.opencode),
  ]
  const repeat = unique(retry.trials, ['GA', 'GB']).map((t) => ({
    ...initial(t, anchors.G),
    commit: retry.versions[t.release].commit,
  }))
  const deferred = laterTask(task, pair, final.trial)
  assert.equal(deferred.first[2].opencode, open.protocol.opencode)
  assert.equal(deferred.first[0].commit, native.versions.A.commit)
  const rows = [...first, ...repeat, ...deferred.first, ...deferred.diagnostics]
  const totals = {
    paidCalls: sum(rows, (r) => r.calls) + deferred.continuation.additionalCalls,
    peakCny: round(sum(rows, (r) => r.peakCny) + deferred.continuation.additionalCny),
  }
  return { model: alias, effort: 'high', first, repeat, deferred, totals }
}
