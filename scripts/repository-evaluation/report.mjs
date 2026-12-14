import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJson, sha } from './study.mjs'
import { classify, demonstratedRegression } from './judge.mjs'

const round = (value) => Number(value.toFixed(9))
const count = (rows, match) => rows.filter(match).length
const tally = (rows, measure) => rows.reduce((n, row) => n + measure(row), 0)
const verified = (row) => row.claimedCompleted && row.delivery === 'managed' && row.independentPassed
const digest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)
const progressFields = ['read', 'edited', 'ranPlan', 'proposed', 'revision', 'planRejected', 'rootUnknown']
const nonnegative = (value) => Number.isFinite(value) && value >= 0

// A success consumes the cost and time of failed attempts too, including aborted questions.
// Keep private candidates, independent results, accepted deliveries and PR checks separate.
export function summarizeGroup(rows, planned) {
  const successes = count(rows, verified)
  const totalMs = tally(rows, (r) => r.durationMs)
  const cost = round(tally(rows, (r) => r.charge.knownCostCny))
  const reservedCny = round(tally(rows, (r) => r.charge.reservedCny))
  const unknownCost = count(rows, (r) => r.costUsd === null || r.charge.reservedCny > 0)
  const complete = planned > 0 && planned === rows.length
  const recoveries = rows.filter((r) => r.recovery)
  return {
    planned,
    observed: rows.length,
    modelCalls:
      rows.every((r) => Number.isSafeInteger(r.calls)) && rows.length ? tally(rows, (r) => r.calls) : null,
    incompleteCalls:
      rows.every((r) => Number.isSafeInteger(r.unknown)) && rows.length ? tally(rows, (r) => r.unknown) : null,
    referenceDisagreements: count(rows, (r) => r.referenceWitness?.observed?.reproduced),
    missing: planned - rows.length,
    claimed: count(rows, (r) => r.claimedCompleted),
    referencePass: count(rows, (r) => r.independentPassed),
    verifiedDeliveries: successes,
    falseSuccess: count(rows, (r) => r.falseSuccess === true),
    uncertainClaims: count(rows, (r) => r.falseSuccess === null),
    privateReplays: count(rows, (r) => r.privateReplay),
    privatePass: count(rows, (r) => r.privateReplay?.passesReference),
    changedMultipleSources: count(rows, (r) => r.files.production >= 2),
    crossFilePass: count(rows, (r) => verified(r) && r.files.production >= 2),
    newTests: count(rows, (r) => r.files.newTests.length),
    effectiveTests: count(rows, (r) => r.effectiveTests),
    testFirst: recoveries.length ? count(recoveries, (r) => r.recovery.testFirst > 0) : null,
    repaired: recoveries.length ? count(recoveries, (r) => r.recovery.repair > 0) : null,
    recoveryObserved: recoveries.length,
    ...(rows.some((r) => r.engine === 'native-v2') && {
      editReplies: {
        analysis: count(rows, (r) => r.initialReply === 'analysis'),
        changes: count(rows, (r) => r.initialReply === 'changes'),
        other: count(rows, (r) => r.initialReply === 'other'),
        missing: count(rows, (r) => r.engine === 'native-v2' && r.initialReply == null),
      },
    }),
    ...(rows.some((r) => r.progress) && {
      progress: {
        observed: count(rows, (r) => r.progress),
        ...Object.fromEntries(progressFields.map((key) => [key, count(rows, (r) => r.progress?.[key])])),
        rejectedAndUnknown: count(rows, (r) => r.progress?.planRejected && r.progress?.rootUnknown),
      },
    }),
    policyObserved: count(rows, (r) => r.policy),
    policyRejections: tally(rows, (r) => r.policy?.rejected ?? 0),
    permissionLimit: count(rows, (r) => r.stop === 'permission_limit'),
    authorObserved: count(rows, (r) => r.author?.drafts),
    initialCoverageGaps: count(rows, (r) => r.author?.firstCoverageGap),
    authorPreflightPasses: count(rows, (r) => r.author?.preflightPassed > 0),
    prReady: count(rows, (r) => r.prReady),
    questions: count(rows, (r) => r.status === 'waiting_input' || r.waitedForReply),
    timeouts: count(rows, (r) => r.deadlineExpired),
    humanReplies: rows.length ? tally(rows, (r) => r.metrics.humanInterventions) : null,
    scriptedActions: rows.length ? tally(rows, (r) => r.scriptedActions) : null,
    knownCny: rows.length ? cost : null,
    unknownCost,
    reservedCny: rows.length ? reservedCny : null,
    averageMsPerSuccess: complete && successes ? Math.round(totalMs / successes) : null,
    estimatedCnyPerSuccess: complete && successes && !unknownCost ? round(cost / successes) : null,
    totalMs: rows.length ? totalMs : null,
  }
}

function passing(suite, expected) {
  return Boolean(
    suite?.passed === true &&
      !suite.timedOut &&
      !suite.error &&
      !suite.errors &&
      !suite.skipped &&
      suite.code === 0 &&
      suite.red === 0 &&
      Number.isSafeInteger(expected) &&
      expected > 0 &&
      suite.total === expected &&
      suite.green === expected &&
      digest(suite.reportDigest),
  )
}

function validTestClaim(row) {
  return (
    demonstratedRegression(row.before, row.after) &&
    digest(row.before.reportDigest) &&
    passing(row.after, row.before.total)
  )
}

const counter = (n) => Number.isSafeInteger(n) && n >= 0
function validCandidateScope({ seal, engine, diagnostic, delivery, patchDigest }) {
  const scope = seal?.candidateView
  if (scope === undefined) return true // historical exports predate the extra diagnostic
  return (
    engine === 'native-v3' &&
    scope != null &&
    counter(scope.privateOmissions) &&
    counter(scope.visibleChanges) &&
    digest(scope.patchDigest) &&
    digest(diagnostic?.patchDigest) &&
    (scope.privateOmissions === 0) === (scope.patchDigest === diagnostic.patchDigest) &&
    (scope.visibleChanges === 0) === (scope.patchDigest === sha('[]')) &&
    scope.matchesDelivery === (delivery === 'managed' && scope.patchDigest === patchDigest)
  )
}

function validDiagnostics({ policy: p, author: a, initialReply, progress, engine }) {
  if (progress !== undefined && (
    engine !== 'native-v3' || !progress || typeof progress !== 'object' ||
    Object.keys(progress).length !== progressFields.length ||
    progressFields.some((key) => typeof progress[key] !== 'boolean')
  )) return false
  if (initialReply != null && (engine !== 'native-v2' || !['changes', 'analysis', 'other'].includes(initialReply)))
    return false
  if (
    p != null &&
    (engine !== 'opencode' ||
      ![p.approved, p.rejected, p.shell, p.unsupported, p.gitWrite, p.other].every(counter) ||
      p.shell + p.unsupported + p.gitWrite + p.other !== p.rejected)
  )
    return false
  if (a == null) return true
  const counts = [a.coverageGaps, a.selections, a.preflightPassed, a.preflightFailed, a.truncated]
  return (
    engine === 'native-v3' &&
    counter(a.authors) &&
    a.authors > 0 &&
    counter(a.drafts) &&
    counts.every((n) => counter(n) && n <= a.drafts) &&
    a.preflightPassed + a.preflightFailed <= a.drafts &&
    (a.drafts > 0
      ? typeof a.firstCoverageGap === 'boolean' &&
        (a.firstCoverageGap ? a.coverageGaps > 0 : a.coverageGaps < a.drafts)
      : a.firstCoverageGap === null)
  )
}
function validateTrial(plan, planned, row) {
  const local = plan.provider === 'loopback'
  const witness = row.referenceWitness
  if (
    !planned ||
    planned.variant !== row.variant ||
    planned.engine !== row.engine ||
    planned.taskId !== row.taskId ||
    row.scopeId !== row.taskId + '/' + row.variant ||
    row.trial !== 1 ||
    row.model !== plan.model ||
    row.provider !== (plan.provider ?? 'deepseek') ||
    !['deepseek', 'loopback'].includes(row.provider) ||
    (row.claimedCompleted && row.status !== 'completed') ||
    (row.calls !== undefined && (!Number.isSafeInteger(row.calls) || row.calls < 0)) ||
    (row.unknown !== undefined &&
      (!Number.isSafeInteger(row.unknown) || row.unknown < 0 || row.unknown > row.calls)) ||
    (local && (!Number.isSafeInteger(row.calls) || !Number.isSafeInteger(row.unknown))) ||
    (witness &&
      (witness.scopeId !== row.scopeId ||
        !digest(witness.planDigest) ||
        !/^[0-9a-f]{40}$/u.test(witness.referenceSha) ||
        !witness.observed ||
        (witness.observed.reproduced &&
          (!digest(witness.observed.reportDigest) ||
            witness.observed.failedAssertions !== witness.observed.red ||
            !(witness.observed.red > 0))))) ||
    !Number.isSafeInteger(row.durationMs) ||
    row.durationMs < 0 ||
    !Number.isSafeInteger(row.scriptedActions) ||
    row.scriptedActions < 0 ||
    !Number.isSafeInteger(row.metrics?.humanInterventions) ||
    row.metrics.humanInterventions < 0 ||
    row.seal?.when !== (plan.closure === 1 ? 'trial_closed' : 'post_grade') ||
    !digest(row.seal?.stateDigest) ||
    !digest(row.seal?.gradeDigest) ||
    !digest(row.ledgerDigest) ||
    !validDiagnostics(row) ||
    !validCandidateScope(row) ||
    !digest(row.trialDigest) ||
    !digest(row.patchDigest) ||
    typeof row.claimedCompleted !== 'boolean' ||
    typeof row.independentPassed !== 'boolean' ||
    typeof row.requiresTest !== 'boolean' ||
    row.requiresTest !== row.taskId.startsWith('repo-')
  )
    throw Error('Invalid trial identity')
  const { knownCostCny, accountedCny, reservedCny, tier } = row.charge ?? {}
  if (
    ![knownCostCny, accountedCny, reservedCny, row.knownCostCny, row.accountedCny, row.reservedCny].every(
      nonnegative,
    ) ||
    (local
      ? tier !== 'local' || accountedCny !== 0 || (row.costUsd !== 0 && row.costUsd !== null)
      : !['off_peak', 'upper_bound'].includes(tier)) ||
    row.reservedCny !== reservedCny ||
    (row.costUsd !== null && !nonnegative(row.costUsd)) ||
    (reservedCny > 0 && row.costUsd !== null) ||
    Math.abs(knownCostCny - (tier === 'off_peak' ? row.knownCostCny / 2 : row.knownCostCny)) > 1.1e-9 ||
    Math.abs(knownCostCny + reservedCny - accountedCny) > 1.1e-9 ||
    Math.abs(row.knownCostCny + row.reservedCny - row.accountedCny) > 1.1e-9
  )
    throw Error('Invalid trial cost')
  const expected = classify(row)
  if (
    Object.entries(expected).some(([key, value]) => row[key] !== value) ||
    (row.independentPassed && (row.delivery !== 'managed' || !passing(row.independent, row.expected))) ||
    (row.publicPassed && !passing(row.publicCheck, row.publicExpected)) ||
    (row.effectiveTests && !validTestClaim(row)) ||
    (row.privateReplay?.effectiveTests &&
      (!row.diagnostic?.newTests?.length || !validTestClaim(row.privateReplay))) ||
    (row.privateReplay?.passesReference && !passing(row.privateReplay.independent, row.expected)) ||
    (row.privateReplay &&
      (row.privateReplay.artifact !== 'C' ||
        row.privateReplay.scopeId !== row.scopeId ||
        !digest(row.diagnostic?.patchDigest) ||
        row.privateReplay.patchDigest !== row.diagnostic.patchDigest ||
        row.privateReplay.passesReference !==
          Boolean(row.privateReplay.independent?.passed && row.privateReplay.independent.total === row.expected)))
  )
    throw Error('Incorrect verdict for ' + row.scopeId)
}

export function buildReport(plan, rows) {
  const agenda = new Map(plan.schedule.map((item) => [item.scopeId, item]))
  if (agenda.size !== plan.schedule.length) throw Error('Duplicate planned trial')
  const seen = new Set()
  for (const row of rows) {
    if (seen.has(row.scopeId)) throw Error('Duplicate trial')
    seen.add(row.scopeId)
    validateTrial(plan, agenda.get(row.scopeId), row)
  }
  const summarize = (condition) => {
    const subset = plan.schedule.filter(condition),
      variants = [...new Set(subset.map((item) => item.variant))]
    return Object.fromEntries(
      variants.map((variant) => [
        variant,
        summarizeGroup(
          rows.filter((row) => condition(row) && row.variant === variant),
          count(subset, (r) => r.variant === variant),
        ),
      ]),
    )
  }
  const accountedCny = round(tally(rows, (row) => row.charge.accountedCny))
  if (
    !nonnegative(plan.maxCny) ||
    accountedCny > plan.maxCny ||
    !nonnegative(plan.calibration?.chargedUpperBoundCny)
  )
    throw Error('Budget mismatch')
  return {
    schemaVersion: 1,
    releaseReady: false,
    observed: rows.length,
    accountedCny,
    calibrationUpperBoundCny: plan.calibration.chargedUpperBoundCny,
    missing: [...agenda.keys()].filter((id) => !seen.has(id)),
    holdout: summarize((item) => item.taskId.startsWith('repo-')),
    historical: summarize((item) => item.taskId.startsWith('devflow-history-')),
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const folder = resolve(process.argv[2] || 'docs/validation/2026-12-13-repository-evaluation')
  const rows = ['holdout', 'historical'].flatMap((name) => readJson(join(folder, name + '.json')).rows)
  console.log(JSON.stringify(buildReport(readJson(join(folder, 'plan.json')), rows), null, 2))
}
