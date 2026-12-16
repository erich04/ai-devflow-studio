import ts from 'typescript'
import type { CodingCommandRunner } from '../coding-command-runner'
import type { CodingCandidateWorkspace, CodingFileOperation } from '../coding-candidate-workspace'
import { reviewCodingChange } from '../coding-source-diagnostics'
import type { NativeCodingSession } from '../native-coding-session'
import {protectedDeliveryPath} from './deliverables'
import { testDelivery,needsRegression,requiresImplementation } from './instructions'
import { unverifiedNewTests, eligibleNewTest, checkNodeLiterals, testSelection } from './extra-tests'
import { conditionalTest, vitestComparisons } from './test-assertions'
import { currentPublicCheck } from './public-checks'
import { redactSensitiveText } from '@ai-devflow/shared'

export class ProposalRepair extends Error {}

function constant(expression: ts.Expression) {
  return ts.isLiteralExpression(expression) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(expression.kind)
}

function vacuous(args: readonly ts.Expression[]) {
  const first = args[0]
  if (!first || args.every(constant)) return true
  if (ts.isBinaryExpression(first)) {
    const { left, right, operatorToken } = first
    return ts.isPropertyAccessExpression(left) && left.name.text === 'length' &&
      operatorToken.kind === ts.SyntaxKind.GreaterThanEqualsToken && ts.isNumericLiteral(right) && right.text === '0'
  }
  return false
}

const suiteNames = new Set(['it', 'test', 'describe', 'suite', 'specify'])

/** Detect obvious non-tests and newly added tautologies. Unknown runners
 * can still use real assertions. This cannot establish behavioral coverage. */
function testSignals(file: string, bytes: Buffer, compareVitest: boolean) {
  const source = ts.createSourceFile(file, bytes.toString('utf8'), ts.ScriptTarget.Latest, true)
  const comparisons = compareVitest ? vitestComparisons(source) : undefined
  let weak = 0, assertions = 0
  const visit = (node: ts.Node) => {
    if (ts.isThrowStatement(node) && (ts.isIfStatement(node.parent) || (ts.isBlock(node.parent) && ts.isIfStatement(node.parent.parent)))) assertions++
    if (ts.isCallExpression(node)) {
      if (compareVitest && conditionalTest(node)) return
      const target = node.expression
      if (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression) &&
          suiteNames.has(target.expression.text) && ['skip', 'todo'].includes(target.name.text)) return
      if (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression) &&
          target.expression.text === 't' && /^(?:equal|same|match|ok|is|throws|rejects)$/u.test(target.name.text)) assertions++
      if (ts.isIdentifier(target) && /^assert[A-Z]/u.test(target.text)) assertions++
      if (ts.isIdentifier(target) && (target.text === 'expect' || comparisons?.has(node))) {
        const matcher = node.parent
        const call = ts.isPropertyAccessExpression(matcher) && ts.isCallExpression(matcher.parent) ? matcher.parent : undefined
        const actual = node.arguments[0]
        const pointlessLength = call && ts.isPropertyAccessExpression(matcher) && matcher.name.text === 'toBeGreaterThanOrEqual' &&
          actual && ts.isPropertyAccessExpression(actual) && actual.name.text === 'length' && call.arguments[0]?.getText(source) === '0'
        // Vitest's optional failure message is not an observed value.
        const values = compareVitest ? node.arguments.slice(0, 1) : node.arguments
        if (pointlessLength || vacuous([...values, ...(call?.arguments ?? [])])) weak++
        else if (ts.isPropertyAccessExpression(matcher)) assertions++
      }
      if ((ts.isIdentifier(target) && target.text === 'assert') || (ts.isPropertyAccessExpression(target) &&
        ts.isIdentifier(target.expression) && target.expression.text === 'assert')) {
        if (vacuous(node.arguments)) weak++
        else assertions++
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return { weak, executable: assertions > 0, text: ts.createPrinter({ removeComments: true }).printFile(source) }
}

const js = /\.(?:[cm]?[jt]s|[jt]sx)$/iu
const testPath = /(?:\.(?:spec|test)\.[\w]+$|(?:^|\/)(?:tests?|__tests__|spec)\/|(?:^|\/)test_.+\.py$|_test\.(?:go|py|rs|rb)$|_spec\.rb$|(?:^|\/)test_.+\.rb$)/iu

export function checkProtectedEdits(delivery:ReturnType<typeof testDelivery>, changes:CodingFileOperation[]){
  const forbidden=changes.find(c=>protectedDeliveryPath(delivery,c.path,Boolean(c.before)))
  if(forbidden) throw new ProposalRepair('preserve_requested_inputs: Restore the protected file '+redactSensitiveText(forbidden.path).value+' to baseline. Ask for clarification if the requested change requires it.')
}

/** Inspect the immutable blobs about to be published. This includes files
 * changed by commands and merged children, regardless of transcript collapse. */
export async function inspectProposal(workspace: CodingCandidateWorkspace, session: NativeCodingSession,
  changes: CodingFileOperation[], digest: string, runner: CodingCommandRunner, signal: AbortSignal, regressionPaths: string[] = []) {
  const delivery=testDelivery(session)
  checkProtectedEdits(delivery,changes)
  const requireTest = needsRegression(session)
  if (!changes.length && !requireTest && requiresImplementation(session))
    throw new ProposalRepair('implementation_missing: The requested implementation has no worktree changes. Inspect the actual target, implement and test it before proposing. If the behavior already exists, show the evidence and ask whether inspection alone is sufficient. Do not make a cosmetic edit.')
  const requestedPath = (file:string) => requireTest && (testPath.test(file) || regressionPaths.includes(file))
  const scoped = delivery.fresh && !session.parent && session.binding?.includeNewTests
  const isTest = (file: string) => requestedPath(file) && (!scoped || eligibleNewTest(session.binding!.context.project.testCommand,file))
  // Only consider an alias when the authorized four-run Vitest comparison
  // still has to establish the failure on the original and success on the fix.
  const compareVitest = !session.parent && !!session.binding?.verifyRegression &&
    testSelection(session.binding.context.project.testCommand)?.runner === 'vitest'
  const ordered = requireTest ? [...changes].sort((a, b) => Number(isTest(b.path)) - Number(isTest(a.path))) : changes
  let parsed = 0, testCount = 0, possibleTest = false, newTautology = false, unexaminedTest = false
  for (const { path, before, after } of ordered) {
    signal.throwIfAborted()
    if (!after || after.hash === before?.hash) continue
    const test = isTest(path) && (!delivery.fresh || !before)
    if (test) testCount++
    if (after.size > 1024 * 1024 || parsed >= 32) {
      // Unknown is not a confirmed omission. Defer to independent execution.
      if (test && testPath.test(path)) unexaminedTest = true
      continue
    }
    if (!js.test(path)) {
      if (test && after.size && /\.(?:go|py|rb|rs|java|kt|swift|php|cs|cpp|c|sh)$/iu.test(path)) {
        parsed++
        const text = (await workspace.blob(after.hash)).toString('utf8')
        if (path.endsWith('.py')) possibleTest ||= /^\s*(?:async\s+)?def test_/mu.test(text) && /(?:^\s*|:\s*)(?:assert\s+|self\.assert|with[ \t]+(?:pytest\.(?:raises|warns)|self\.assert(?:Raises|Warns|Logs|NoLogs)))/mu.test(text)
        else if (testPath.test(path)) unexaminedTest = true
      }
      continue
    }
    parsed++
    const bytes = await workspace.blob(after.hash)
    const { syntax: check, duplicate, newSyntaxError } = await reviewCodingChange(
      path, bytes, after.hash, before ?? undefined, hash => workspace.blob(hash), checkNodeLiterals(session, path),
    )
    if (duplicate) {
      throw new ProposalRepair('duplicate_implementation: ' + JSON.stringify({
        ...duplicate, path: redactSensitiveText(path).value,
      }) + '. Review both locations before resubmitting. No revision frozen.')
    }
    if (check?.status === 'syntax_error' && newSyntaxError) {
      const location = 'diagnostics' in check ? check.diagnostics[0] : undefined
      throw new ProposalRepair('repair_syntax: ' + JSON.stringify({ path: redactSensitiveText(path).value, hash: after.hash, ...location }) +
        '. Read the surrounding lines, repair the syntax and resubmit. No revision frozen.')
    }
    if (test) {
      const next = testSignals(path, bytes, compareVitest)
      const old = before && before.size <= 1024 * 1024 ? testSignals(path, await workspace.blob(before.hash), compareVitest) : undefined
      if (next.weak > (old?.weak ?? 0)) newTautology = true
      if (next.executable && next.text !== old?.text) possibleTest = true
    }
  }
  const check=await currentPublicCheck(session,digest,runner)
  if (check==='failed') throw new ProposalRepair('failed_current_check: The configured test command failed on these exact bytes. Inspect its log, fix and rerun. A successful fresh run can resolve transient failures.')
  if (await unverifiedNewTests(session, changes,digest,runner)) throw new ProposalRepair('unverified_new_tests: Run the authorized run_test_plan on this exact revision and observe completion before submission. If the test files cannot run, explain the coverage gap.')
  if (scoped && !testCount && changes.some(c=>c.kind==='create'&&requestedPath(c.path)))
    throw new ProposalRepair('unselected_regression: The requested new test is outside the authorized test file patterns. Choose a runnable filename for the saved runner and run_test_plan again. A regressionPaths label alone cannot select a test.')
  if (delivery.fresh && !testCount)throw new ProposalRepair('missing_regression: Supply the requested standalone test in a new file, using live behavior and assertions.')
  if (delivery.run && check!=='passed')throw new ProposalRepair('unverified_test_plan: Run the authorized run_test_plan and verify success on the current bytes. An earlier revision does not count.')
  if (!requireTest) return
  if (!testCount) throw new ProposalRepair('missing_regression: Add the requested test in a test file. For custom locations provide changed regressionPaths. Exercise the public behavior, including a case that fails before the fix.')
  if (newTautology || (!possibleTest && !unexaminedTest)) throw new ProposalRepair('ineffective_regression: Use an active test with observable assertions. Remove empty, skipped and constant checks. Assert an observed result from the changed public route under a counterexample.')
}
