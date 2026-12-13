import { decideCodingCommand, type CodingComparisonOutcome, type CodingComparisonOffer } from '@ai-devflow/shared'
import { codingRelativePath, type CodingRevision } from './coding-candidate-workspace'
import type { NativeCodingSession } from './native-coding-session'

type FailureLocation = { file: number; line: number }
export function validLocations(value: unknown, files: number, failed: number): value is FailureLocation[] {
  return (
    Array.isArray(value) &&
    value.length <= Math.min(5, failed) &&
    value.every(
      (item) =>
        item &&
        Object.keys(item).length === 2 &&
        Number.isSafeInteger(item.file) &&
        item.file >= 0 &&
        item.file < files &&
        Number.isSafeInteger(item.line) &&
        item.line > 0 &&
        item.line <= 524289,
    )
  )
}

export type ObservedSuite =
  | {
      state: 'passed' | 'assertions'
      casesDigest: string
      failuresDigest: string
      tests: number
      assertionsFailed: number
      locations?: FailureLocation[]
    }
  | { state: 'invalid' | 'timed_out' | 'unavailable' | 'interrupted' }

export const testObserverFile = '.devflow-node-test-observer.mjs'
export function testInvocation(paths: string[]) {
  return {
    executable: 'node',
    args: ['--test', '--test-reporter=./' + testObserverFile, '--', ...paths.map((p) => './' + p)],
  }
}

export function comparisonPaths(revision: CodingRevision): string[] | undefined {
  // Only new, standalone test programs can be overlaid on an unchanged base.
  // No fixture, test configuration, dependency, rename or command from the caller.
  const created = revision.operations.filter(
    (op) => op.kind === 'create' && /\.(test|spec)\.[cm]?[jt]s$/u.test(op.path),
  )
  if (!created.length || created.length > 8) return
  const existing = new Set(revision.base.files.map((f) => f.path.toLowerCase()))
  const target = new Map(revision.target.files.map((f) => [f.path, f]))
  if (existing.has(testObserverFile) || revision.target.files.some((f) => f.path.toLowerCase() === testObserverFile))
    return
  const unique = new Set<string>()
  for (const op of created) {
    const p = op.path
    const file = target.get(p)
    if (
      p.length > 512 ||
      !/^[\p{L}\p{N} _@./-]+$/u.test(p) ||
      p.split('/').some((s) => s.startsWith('.') || s === 'node_modules' || !s) ||
      !file ||
      !op.after ||
      op.before ||
      file.hash !== op.after.hash ||
      file.mode !== op.after.mode ||
      !file.size ||
      file.size > 512 * 1024 ||
      existing.has(p.toLowerCase()) ||
      unique.has(p.toLowerCase()) ||
      revision.renames?.some((r) => r.path === p)
    )
      return
    codingRelativePath(p)
    unique.add(p.toLowerCase())
  }
  return created.map((op) => op.path).sort()
}

export function comparisonPlan(session: NativeCodingSession): CodingComparisonOffer | undefined {
  const b = session.binding,
    profile = b?.profile
  if (
    !b?.executionGranted ||
    session.parent ||
    session.privateAcceptanceFor ||
    session.status !== 'review' ||
    session.pendingInput.length ||
    b.manualValidationPlan ||
    profile?.kind !== 'container' ||
    profile.network !== 'none' ||
    !/^\S+@sha256:[a-f0-9]{64}$/u.test(profile.image) ||
    session.children.some((c) => c.state === 'active' && !c.reviewRevision)
  )
    return
  const revision = session.revisions.at(-1)
  if (
    !revision ||
    revision.sessionId !== session.id ||
    revision.codingRunId !== session.codingRunId ||
    revision.objectiveVersion !== session.objectiveVersion
  )
    return
  const paths = comparisonPaths(revision)
  if (!paths) return
  const deny = (args: string[]) =>
    decideCodingCommand({
      mode: 'ask',
      sandboxed: true,
      rules: b.permissionPolicy?.rules ?? [],
      executable: 'node',
      args,
    }) === 'deny'
  // Respect both the actual argv and direct invocations declared by the operator.
  if (
    deny(testInvocation(paths).args) ||
    deny(['--test', ...paths]) ||
    paths.some((p) => deny(['--test', p]) || deny(['--test', './' + p]))
  )
    return
  return { revisionDigest: revision.digest, paths, image: profile.image }
}

/** Interleave A B B A. Compare the actual test identities and failing tests,
 * never elapsed time, console text or the model's opinion. */
export function comparisonResult(runs: ObservedSuite[]): CodingComparisonOutcome {
  // If the old module failed during setup, the target still gets one
  // diagnostic run. A timeout or cancellation there takes precedence.
  for (const suite of runs)
    if (!('tests' in suite) && suite.state !== 'invalid') return { status: 'inconclusive', reason: suite.state }
  if (runs.some((s) => s.state === 'invalid')) return { status: 'inconclusive', reason: 'invalid' }
  const valid = runs.filter((s) => 'tests' in s)
  if (valid.length !== 4) return { status: 'inconclusive', reason: 'interrupted' }
  const [before, after, again, control] = valid
  const equal = (a: (typeof valid)[number], b: (typeof valid)[number]) =>
    a.state === b.state &&
    a.tests === b.tests &&
    a.casesDigest === b.casesDigest &&
    a.assertionsFailed === b.assertionsFailed &&
    a.failuresDigest === b.failuresDigest
  if (!equal(before!, control!) || !equal(after!, again!)) return { status: 'inconclusive', reason: 'unstable' }
  if (before!.casesDigest !== after!.casesDigest || before!.tests !== after!.tests)
    return { status: 'inconclusive', reason: 'different_cases' }
  if (after!.state === 'assertions') return { status: 'candidate_failed' }
  return { status: before!.state === 'assertions' ? 'changed' : 'unchanged' }
}
