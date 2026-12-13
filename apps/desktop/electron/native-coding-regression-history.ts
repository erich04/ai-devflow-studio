import { isDeepStrictEqual } from 'node:util'
import {
  redactSensitiveText,
  type CodingComparisonOffer,
  type CodingPeerDecision,
  type CodingTestComparison,
} from '@ai-devflow/shared'
import { codingActiveMilliseconds } from './coding-activity-clock'
import { comparisonPaths, comparisonPlan, comparisonResult, validLocations } from './native-coding-regression'
import type { ComparisonRun } from './native-coding-regression-runner'
import type { NativeCodingSession } from './native-coding-session'

export type TestComparisonRecord = CodingComparisonOffer & {
  version: 1
  operationId: string
  startedAt: string
  completedAt?: string
  runs?: ComparisonRun[]
  decisions?: CodingPeerDecision[]
}

const sha = (x: unknown) => typeof x === 'string' && /^[a-f0-9]{64}$/u.test(x)
const validTime = (x: unknown) => typeof x === 'string' && Number.isFinite(Date.parse(x))

function validRun(run: ComparisonRun, i: number, files: number) {
  if (!run || run.tree !== ['base', 'target', 'target', 'base'][i] || !run.suite) return false
  const s = run.suite
  if (!('tests' in s)) return ['interrupted', 'unavailable', 'invalid', 'timed_out'].includes(s.state)
  return (
    validLocations(s.locations, files, s.assertionsFailed) &&
    Boolean(s.locations.length) === Boolean(s.assertionsFailed) &&
    !!run.commandId &&
    sha(run.planDigest) &&
    sha(run.treeDigest) &&
    sha(run.stdoutDigest) &&
    sha(s.casesDigest) &&
    sha(s.failuresDigest) &&
    Number.isSafeInteger(s.tests) &&
    s.tests > 0 &&
    s.tests <= 10000 &&
    Number.isSafeInteger(s.assertionsFailed) &&
    s.assertionsFailed >= 0 &&
    s.assertionsFailed <= s.tests &&
    s.state === (s.assertionsFailed ? 'assertions' : 'passed')
  )
}

export function validateComparisonHistory(root: NativeCodingSession, previous?: NativeCodingSession) {
  const before = previous?.comparisons ?? [],
    records = root.comparisons ?? []
  if (!Array.isArray(records) || records.length < before.length) throw new Error('Invalid test comparison history')
  const seen = new Set<string>()
  for (const [i, current] of records.entries()) {
    const { runs, completedAt, decisions, ...start } = current
    const source = root.revisions.find((r) => r.digest === current.revisionDigest)
    if (
      current.version !== 1 ||
      !source ||
      source.sessionId !== root.id ||
      root.binding?.profile.kind !== 'container' ||
      root.binding.profile.network !== 'none' ||
      current.image !== root.binding.profile.image ||
      !isDeepStrictEqual(comparisonPaths(source), current.paths) ||
      !current.paths.length ||
      !root.commands.some((c) => c.id === current.operationId) ||
      seen.has(current.operationId) ||
      !validTime(current.startedAt) ||
      (runs === undefined
        ? completedAt !== undefined || decisions !== undefined || i !== records.length - 1
        : !validTime(completedAt) ||
          !Array.isArray(runs) ||
          !runs.length ||
          runs.length > 4 ||
          !runs.every((run, index) => validRun(run, index, current.paths.length))) ||
      (decisions !== undefined &&
        (!Array.isArray(decisions) ||
          decisions.some(
            (d) =>
              !d?.actorId ||
              !validTime(d.at) ||
              !['accepted', 'returned', 'overridden'].includes(d.decision) ||
              (d.decision === 'overridden' && !d.reason?.trim()),
          )))
    )
      throw new Error('Invalid test comparison record')
    seen.add(current.operationId)
    const old = before[i]
    if (!old) continue
    const { runs: oldRuns, completedAt: oldTime, decisions: oldDecisions, ...oldStart } = old
    if (
      !isDeepStrictEqual(start, oldStart) ||
      (oldRuns && (!isDeepStrictEqual(oldRuns, runs) || oldTime !== completedAt)) ||
      (oldDecisions && !isDeepStrictEqual(oldDecisions, decisions?.slice(0, oldDecisions.length)))
    )
      throw new Error('Test comparison evidence cannot be rewritten')
  }
}

function current(root: NativeCodingSession) {
  const revision = root.revisions.at(-1)
  if (!revision || revision.objectiveVersion !== root.objectiveVersion) return []
  return root.comparisons?.filter((c) => c.revisionDigest === revision.digest) ?? []
}

export function visibleComparison(root: NativeCodingSession): CodingTestComparison | undefined {
  const attempts = current(root),
    record = attempts.at(-1)
  if (!record) return
  const { paths, revisionDigest, image, runs } = record
  const offer = {
    paths: paths.map((p) => redactSensitiveText(p).value),
    revisionDigest,
    image,
    attempts: attempts.length,
  }
  if (!runs) return { ...offer, status: 'running' }
  const outcome = comparisonResult(runs.map((r) => r.suite))
  const before = runs[0]?.suite,
    after = runs[1]?.suite
  const location = ({ file, line }: { file: number; line: number }) => offer.paths[file] + ':' + line
  const partial = (s: typeof before) =>
    s?.state === 'passed' || s?.state === 'assertions' || s?.state === 'invalid' ? s.state : undefined
  const base = partial(before),
    target = partial(after)
  return {
    ...offer,
    ...outcome,
    ...(outcome.status === 'inconclusive' &&
      outcome.reason === 'invalid' &&
      runs.length === 2 &&
      base &&
      target && { firstPair: { base, target } }),
    ...(outcome.status !== 'inconclusive' &&
      before &&
      'tests' in before &&
      after &&
      'tests' in after && {
        tests: before.tests,
        failedBefore: before.assertionsFailed,
        failedAfter: after.assertionsFailed,
        ...(before.locations?.length && { locationsBefore: before.locations.map(location) }),
        ...(after.locations?.length && { locationsAfter: after.locations.map(location) }),
      }),
    ...(record.decisions?.length && { decision: record.decisions.at(-1)! }),
  }
}

export function comparisonOffer(root: NativeCodingSession) {
  const result = visibleComparison(root)
  if (
    result &&
    (result.attempts >= 2 ||
      result.decision ||
      result.status !== 'inconclusive' ||
      !['interrupted', 'unavailable', 'timed_out'].includes(result.reason))
  )
    return
  if (
    codingActiveMilliseconds(root.activity) >= root.limits.maxActiveMilliseconds ||
    (root.operatorDeadlineAt && Date.parse(root.operatorDeadlineAt) <= Date.now()) ||
    Date.parse(root.binding?.authorizationExpiresAt ?? root.createdAt) <= Date.now()
  )
    return
  const plan = comparisonPlan(root)
  if (plan && !plan.paths.some((p) => redactSensitiveText(p).redacted)) return plan
}

export function finishComparison(root: NativeCodingSession, operationId: string, runs: ComparisonRun[]) {
  const record = root.comparisons?.at(-1)
  if (!record || record.operationId !== operationId || record.runs) throw new Error('Stale test comparison')
  record.runs = runs
  record.completedAt = new Date().toISOString()
}

export function settleComparison(root: NativeCodingSession, action: 'reject' | 'approve', override?: string) {
  const record = current(root).at(-1),
    result = visibleComparison(root)
  if (!record || !result) {
    if (override !== undefined) throw new Error('No test comparison to override')
    return
  }
  if (result.status === 'running') throw new Error('Wait for the test comparison before deciding')
  const concern = result.status !== 'changed'
  if (action === 'approve' && concern !== Boolean(override?.trim()))
    throw new Error('Explain the decision to override this test comparison')
  record.decisions ??= []
  record.decisions.push({
    actorId: root.binding!.context.requestedBy,
    at: new Date().toISOString(),
    decision: action === 'reject' ? 'returned' : concern ? 'overridden' : 'accepted',
    ...(override && { reason: redactSensitiveText(override.trim()).value }),
  })
  if (action === 'reject') {
    // No model text, log contents or private acceptance. All facts come from the host.
    const {
      revisionDigest,
      paths,
      status,
      tests,
      failedBefore,
      failedAfter,
      locationsBefore,
      locationsAfter,
      firstPair,
    } = result
    const instruction =
      status === 'unchanged'
        ? 'Both trees passed. Check that a new assertion actually reproduces the requested defect, unless the test is only for preservation.'
        : status === 'candidate_failed'
          ? 'An assertion fails on the proposed implementation. Recheck the requirement, implementation and assertion.'
          : status === 'inconclusive'
            ? 'No reliable comparison. Check imports, skipped tests and determinism.'
            : 'The tests detect a change, but the operator requested revision.'
    root.transcript.push({
      role: 'user',
      content:
        '[DevFlow host observation]\n' +
        JSON.stringify({
          type: 'public_test_comparison',
          revisionDigest,
          paths,
          status,
          tests,
          failedBefore,
          failedAfter,
          locationsBefore,
          locationsAfter,
          firstPair,
          ...(result.status === 'inconclusive' && { reason: result.reason }),
          instruction,
        }),
    })
  }
}
