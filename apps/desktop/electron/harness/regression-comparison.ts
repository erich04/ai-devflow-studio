import { comparisonResult } from '../native-coding-regression'
import { codingDigest } from '../coding-candidate-workspace'
import { row } from './public-checks'
export class RegressionRejection extends Error {}
type Outcome = { exitCode: number | null; data: unknown }
type Comparison = { marker: string; controls: string[]; added: string[] }
// Only report a category for a newly added file. The runner cannot supply
// instructions or lower the bar for a passing comparison.
export function rejectSetup(outcome: Outcome, input: Comparison, original: boolean) {
  const data = row(outcome.data)
  if (!data?.setupIssue) return
  const problem = row(data.setupIssue)
  if (
    outcome.exitCode !== 1 ||
    data.marker !== input.marker ||
    typeof problem?.file !== 'string' ||
    !input.added.includes(problem.file) ||
    (problem.kind !== 'missing_call' && problem.kind !== 'import')
  ) {
    throw new RegressionRejection('Unexpected regression setup failure. Check the saved command and test setup.')
  }
  const reason = problem.kind === 'missing_call' ? 'a missing function' : 'an invalid import'
  if (!original)
    throw new RegressionRejection(
      'A new test hit ' + reason + ' in the candidate. Fix the test setup and implementation before resubmitting.',
    )
  throw new RegressionRejection(
    'ineffective_regression: A new test stopped on the original code before an assertion due to ' +
      reason +
      '. Use an existing public caller on both versions. Assert its incorrect result on the original. Do not skip the call, catch setup errors or branch on API availability.',
  )
}
function read(outcome: Outcome, input: Comparison) {
  const data = row(outcome.data)
  const invalid = () =>
    new RegressionRejection(
      'Incomplete or inconsistent regression report. Check discovery, duplicates, skipped tests, setup and cleanup for every selected file.',
    )
  if (
    data?.marker !== input.marker ||
    data.complete !== true ||
    !Array.isArray(data.cases) ||
    !data.cases.length ||
    data.cases.length > 4096
  )
    throw invalid()
  const existing = new Set(input.controls),
    additions = new Set(input.added),
    missing = new Set([...existing, ...additions])
  if (!existing.size || !additions.size || missing.size !== input.controls.length + input.added.length)
    throw invalid()
  const ids = new Set<string>()
  let controls = 0,
    failures: string[] = []
  for (const item of data.cases) {
    const entry = row(item)
    if (
      !entry ||
      typeof entry.file !== 'string' ||
      typeof entry.id !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(entry.id) ||
      (!existing.has(entry.file) && !additions.has(entry.file))
    )
      throw invalid()
    const id = JSON.stringify([entry.file, entry.id])
    if (ids.has(id)) throw invalid()
    ids.add(id)
    missing.delete(entry.file)
    if (existing.has(entry.file)) {
      if (entry.status !== 'pass')
        throw new RegressionRejection(
          'A saved control did not pass. Recheck the original suite and test isolation.',
        )
      controls++
    } else if (entry.status === 'assertion') failures.push(id)
    else if (entry.status !== 'pass') throw invalid()
  }
  if (missing.size || outcome.exitCode !== (failures.length ? 1 : 0)) throw invalid()
  return {
    controls,
    newTests: ids.size - controls,
    caseDigest: codingDigest(JSON.stringify([...ids].sort())),
    failed: failures.length,
    failuresDigest: codingDigest(JSON.stringify(failures.sort())),
  }
}

// Suites are project-controlled. No test output can grant permission or
// replace independent acceptance. Require complete, comparable reports.
export function compareFour(input: Comparison, observations: Outcome[]) {
  if (observations.length !== 4) throw new RegressionRejection('Need all four isolated runs')
  const snapshots = observations.map((item, i) => {
    rejectSetup(item, input, i === 0 || i === 3)
    return read(item, input)
  })
  const outcome = comparisonResult(
    snapshots.map((row) => ({
      state: row.failed ? 'assertions' : 'passed',
      tests: row.controls + row.newTests,
      assertionsFailed: row.failed,
      casesDigest: row.caseDigest,
      failuresDigest: row.failuresDigest,
    })),
  )
  if (outcome.status === 'inconclusive')
    throw new RegressionRejection(
      outcome.reason === 'unstable'
        ? 'Unstable regression. The same bytes gave different results. Eliminate nondeterminism, shared state and timing assumptions.'
        : 'Different tests ran on the two snapshots. Keep all test names and routes stable.',
    )
  if (outcome.status === 'candidate_failed')
    throw new RegressionRejection(
      'A new test failed in a clean candidate. Check missing state and the proposed fix.',
    )
  if (outcome.status !== 'changed')
    throw new RegressionRejection(
      'ineffective_regression: The new tests did not reproduce the issue on the original code. Trigger the missing behavior and assert the required observable result.',
    )
  const { controls, newTests, caseDigest, failed: failedBefore, failuresDigest } = snapshots[0]!
  return { controls, newTests, caseDigest, failedBefore, failuresDigest }
}
