import ts from 'typescript'
import type { CodingCommandRunner } from '../coding-command-runner'
import type { CodingCandidateWorkspace, CodingFileOperation } from '../coding-candidate-workspace'
import { codingSourceDiagnostics } from '../coding-source-diagnostics'
import type { NativeCodingSession } from '../native-coding-session'
import { needsRegression } from './instructions'
import { failedCurrentCheck } from './public-checks'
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
function testSignals(file: string, bytes: Buffer) {
  const source = ts.createSourceFile(file, bytes.toString('utf8'), ts.ScriptTarget.Latest, true)
  let weak = 0, assertions = 0
  const visit = (node: ts.Node) => {
    if (ts.isThrowStatement(node) && (ts.isIfStatement(node.parent) || (ts.isBlock(node.parent) && ts.isIfStatement(node.parent.parent)))) assertions++
    if (ts.isCallExpression(node)) {
      const target = node.expression
      if (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression) &&
          suiteNames.has(target.expression.text) && ['skip', 'todo'].includes(target.name.text)) return
      if (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression) &&
          target.expression.text === 't' && /^(?:equal|same|match|ok|is|throws|rejects)$/u.test(target.name.text)) assertions++
      if (ts.isIdentifier(target) && /^assert[A-Z]/u.test(target.text)) assertions++
      if (ts.isIdentifier(target) && target.text === 'expect') {
        const matcher = node.parent
        const call = ts.isPropertyAccessExpression(matcher) && ts.isCallExpression(matcher.parent) ? matcher.parent : undefined
        const actual = node.arguments[0]
        const pointlessLength = call && ts.isPropertyAccessExpression(matcher) && matcher.name.text === 'toBeGreaterThanOrEqual' &&
          actual && ts.isPropertyAccessExpression(actual) && actual.name.text === 'length' && call.arguments[0]?.getText(source) === '0'
        if (pointlessLength || vacuous([...node.arguments, ...(call?.arguments ?? [])])) weak++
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
const testPath = /(?:\.(?:spec|test)\.[\w]+$|(?:^|\/)(?:tests?|__tests__|spec)\/|(?:^|\/)test_.+\.py$|_test\.(?:go|py|rs)$)/iu

/** Inspect the immutable blobs about to be published. This includes files
 * changed by commands and merged children, regardless of transcript collapse. */
export async function inspectProposal(workspace: CodingCandidateWorkspace, session: NativeCodingSession,
  changes: CodingFileOperation[], digest: string, runner: CodingCommandRunner, signal: AbortSignal, regressionPaths: string[] = []) {
  const requireTest = needsRegression(session)
  const isTest = (file: string) => requireTest && (testPath.test(file) || regressionPaths.includes(file))
  const ordered = requireTest ? [...changes].sort((a, b) => Number(isTest(b.path)) - Number(isTest(a.path))) : changes
  let parsed = 0, testCount = 0, possibleTest = false, newTautology = false, unexaminedTest = false
  for (const { path, before, after } of ordered) {
    signal.throwIfAborted()
    if (!after || after.hash === before?.hash) continue
    const test = isTest(path)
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
        if (path.endsWith('.py')) possibleTest ||= /^\s*(?:async\s+)?def test_/mu.test(text) && /^\s*(?:assert\s+|self\.assert|with pytest\.(?:raises|warns))/mu.test(text)
        else if (testPath.test(path)) unexaminedTest = true
      }
      continue
    }
    parsed++
    const bytes = await workspace.blob(after.hash)
    const check = codingSourceDiagnostics(path, bytes, after.hash)
    if (check?.status === 'syntax_error' && (!before || before.size <= 1024 * 1024 &&
      codingSourceDiagnostics(path, await workspace.blob(before.hash), before.hash)?.status !== 'syntax_error')) {
      const location = 'diagnostics' in check ? check.diagnostics[0] : undefined
      throw new ProposalRepair('repair_syntax: ' + JSON.stringify({ path: redactSensitiveText(path).value, hash: after.hash, ...location }) +
        '. Read the surrounding lines, repair the syntax and resubmit. No revision frozen.')
    }
    if (test) {
      const next = testSignals(path, bytes)
      const old = before && before.size <= 1024 * 1024 ? testSignals(path, await workspace.blob(before.hash)) : undefined
      if (next.weak > (old?.weak ?? 0)) newTautology = true
      if (next.executable && next.text !== old?.text) possibleTest = true
    }
  }
  if (await failedCurrentCheck(session, digest, runner)) throw new ProposalRepair('failed_current_check: The configured test command failed on these exact bytes. Inspect its log, fix and rerun. A successful fresh run can resolve transient failures.')
  if (!requireTest) return
  if (!testCount) throw new ProposalRepair('missing_regression: Add the requested test in a test file. For custom locations provide changed regressionPaths. Exercise the public behavior, including a case that fails before the fix.')
  if (newTautology || (!possibleTest && !unexaminedTest)) throw new ProposalRepair('ineffective_regression: Use an active test with observable assertions. Remove empty, skipped and constant checks. Assert an observed result from the changed public route under a counterexample.')
}
