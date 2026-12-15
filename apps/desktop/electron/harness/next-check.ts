import type { DevelopmentStep } from '@ai-devflow/shared'
import type { CodingToolReceipt, NativeCodingSession } from '../native-coding-session'
import type { TestDelivery } from './deliverables'
import { eligibleNewTest } from './extra-tests'
import { regressionPolicy, requiresImplementation } from './instructions'
import { safeNodeModule } from './node-test-reach'
import { observedSelection, publicCommandData, row, type checks } from './public-checks'

const run = {
  next: 'verify',
  action:
    'Use run_test_plan with waitMs 10000 on the current revision. If still running, follow its id with read_command. A custom run_command may need separate permission.',
} as const

// Prefer a concrete missing prerequisite over a generic suggestion to submit.
// No command is executed and neither a new test nor a specific change is
// required by this hint. The submission checks operate on fresh snapshots.
export function nextCheck(
  session: NativeCodingSession,
  requested: TestDelivery,
  touched: ReadonlySet<string>,
  latest: ReturnType<typeof checks>[number] | undefined,
  receipts: CodingToolReceipt[],
  stale: boolean,
): { next: DevelopmentStep; action: string } | undefined {
  const binding = session.binding
  if (
    !binding?.executionGranted ||
    binding.manualValidationPlan ||
    session.privateAcceptanceFor ||
    session.parent ||
    !touched.size
  )
    return
  if (stale)
    return {
      next: 'verify',
      action: 'The observed test result no longer matches this candidate. Check recent changes. ' + run.action,
    }
  const fresh =
    binding.includeNewTests &&
    (requested.fresh || binding.verifyRegression) &&
    regressionPolicy(session) !== 'skip'
  if (!latest?.passed) {
    if (fresh && [...touched].some((path) => eligibleNewTest(binding.context.project.testCommand, path)))
      return run
    if (requested.run && !fresh) return run
    if (fresh)
      return {
        next: 'add_regression',
        action: 'Add the requested standalone counterexample in a new eligible test file, then run_test_plan.',
      }
    return
  }
  const launch = row(receipts[latest.index]?.result)
  if (fresh && !launch?.selectionDigest)
    return {
      next: 'add_regression',
      action:
        'The saved command passed without selecting a new test file. Check its name and coverage before submitting.',
    }
  if (launch?.onlyNewTests === true) {
    if (binding.verifyRegression)
      return {
        next: 'add_regression',
        action:
          'The new tests already passed on the original code. Exercise the missing behavior with a discriminating assertion before changing implementation.',
      }
    if (requiresImplementation(session))
      return {
        next: 'implement',
        action:
          'Only new tests changed. Check the requested implementation against the original. Repair a demonstrated gap or explain why the behavior already exists.',
      }
  }
  if (binding.includeNewTests && latest.observedAt === receipts.length - 1) {
    const check = publicCommandData(observedSelection(receipts, latest))
    const helpers = row(check?.baselineCalls)?.symbols
    if (binding.verifyRegression && fresh && Array.isArray(helpers) && helpers.length)
      return {
        next: 'add_regression',
        action:
          'The public run passed. Check baselineCalls for a function that may be missing on the original. Exercise the existing public caller on both versions. Preserve the expected result and rerun the saved plan. The original must reach the assertion.',
      }
    const gaps = check?.newTestGap
    if (
      Array.isArray(gaps) &&
      gaps.length &&
      gaps.length <= 4 &&
      gaps.every((name) => typeof name === 'string' && touched.has(name) && safeNodeModule(name))
    )
      return {
        next: 'verify',
        action:
          'New tests have no literal import path to ' +
          gaps.join(', ') +
          '. This is a static hint only. Check the changed caller at a public boundary if in scope. Add a distinguishing case and rerun if feasible, otherwise note the gap in your proposal.',
      }
  }
}
