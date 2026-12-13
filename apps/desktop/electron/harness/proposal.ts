import ts from 'typescript'
import type { CodingCandidateWorkspace, CodingFileOperation } from '../coding-candidate-workspace'
import { codingSourceDiagnostics } from '../coding-source-diagnostics'
import type { NativeCodingSession } from '../native-coding-session'
import { failedCurrentCheck } from './public-checks'
import { redactSensitiveText } from '@ai-devflow/shared'

export class ProposalRepair extends Error {}

// Do not infer a hard obligation from generic mentions of a test suite,
// repository text, model messages, or superseded instructions.
export function needsRegression(session: NativeCodingSession) {
  if (session.parent) return false
  const inputs = session.independentVerification?.humanInputs ?? []
  const sources = [session.objective, ...session.acceptance.map(row => row.text), ...inputs.map(item => item.text)]
  let required = false
  for (const text of sources) for (const sentence of text.split(/[。！？，.!?;,\n]/u)) {
    if (/(?:\b(?:do not|don't|avoid|skip|no need to)\s+(?:add |write )?(?:new |regression )?tests?\b|(?:无需|禁止|不(?:用|必|要|需|可))(?:新增|补充|补上|添加|增加|编写)?(?:回归|单元)?测试)/iu.test(sentence)) {
      required = false
      continue
    }
    if (/(?:\b(?:no|not|without|optional|avoid|skip|don't|if possible)\b|不(?:用|必|要|需|可)|无需|禁止|可选)/iu.test(sentence)) continue
    if (/(?:\b(?:add|write|include|create)\s+(?:(?:a|an|new|unit|regression|integration|automated|end-to-end|failing|focused|e2e)\s+){0,4}tests?\b|(?:新增|补充|补上|添加|增加|编写)(?:一个|一条|相应的|对应的|新的|单元|回归|集成|自动化|端到端){0,3}(?:测试|用例))/iu.test(sentence)) required = true
  }
  return required
}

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
  let weak = 0, assertions = 0, active = 0
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const target = node.expression
      if (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression) &&
          suiteNames.has(target.expression.text) && ['skip', 'todo'].includes(target.name.text)) return
      if (ts.isIdentifier(target) && suiteNames.has(target.text)) {
        const callback = node.arguments.at(-1)
        if (callback && (ts.isFunctionExpression(callback) || ts.isArrowFunction(callback)) &&
          (!ts.isBlock(callback.body) || callback.body.statements.length)) active++
      }
      if (ts.isIdentifier(target) && target.text === 'expect') {
        const matcher = node.parent
        const call = ts.isPropertyAccessExpression(matcher) && ts.isCallExpression(matcher.parent) ? matcher.parent : undefined
        const actual = node.arguments[0]
        const pointlessLength = call && ts.isPropertyAccessExpression(matcher) && matcher.name.text === 'toBeGreaterThanOrEqual' &&
          actual && ts.isPropertyAccessExpression(actual) && actual.name.text === 'length' && call.arguments[0]?.getText(source) === '0'
        if (pointlessLength || vacuous([...node.arguments, ...(call?.arguments ?? [])])) weak++
        else assertions++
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
  return { weak, executable: active + assertions > 0, text: ts.createPrinter({ removeComments: true }).printFile(source) }
}

const js = /\.(?:[cm]?[jt]s|[jt]sx)$/iu
const testPath = /(?:\.(?:spec|test)\.[\w]+$|(?:^|\/)(?:tests?|__tests__|spec)\/|(?:^|\/)test_.+\.py$|_test\.(?:go|py|rs)$)/iu

/** Inspect the immutable blobs about to be published. This includes files
 * changed by commands and merged children, regardless of transcript collapse. */
export async function inspectProposal(workspace: CodingCandidateWorkspace, session: NativeCodingSession,
  changes: CodingFileOperation[], digest: string, signal: AbortSignal, regressionPaths: string[] = []) {
  const requireTest = needsRegression(session)
  let parsed = 0, testCount = 0, possibleTest = false, newTautology = false
  for (const { path, before, after } of changes) {
    signal.throwIfAborted()
    if (!after || after.hash === before?.hash) continue
    const test = requireTest && (testPath.test(path) || regressionPaths.includes(path))
    if (test) testCount++
    if (!js.test(path) || after.size > 1024 * 1024 || parsed >= 32) {
      if (test && after.size && !js.test(path) && /\.(?:go|py|rb|rs|java|kt|swift|php|cs|cpp|c|sh)$/iu.test(path)) possibleTest = true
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
  if (failedCurrentCheck(session, digest)) throw new ProposalRepair('failed_current_check: The configured test command failed on these exact bytes. Inspect its log, fix and rerun. A successful fresh run can resolve transient failures.')
  if (!requireTest) return
  if (!testCount) throw new ProposalRepair('missing_regression: Add the requested test in a test file. For custom locations provide changed regressionPaths. Exercise the public behavior, including a case that fails before the fix.')
  if (newTautology || !possibleTest) throw new ProposalRepair('ineffective_regression: Use an active test with observable assertions. Remove empty, skipped and constant checks. Assert an observed result from the changed public route under a counterexample.')
}
