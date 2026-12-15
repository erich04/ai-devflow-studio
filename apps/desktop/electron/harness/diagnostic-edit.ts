import ts from 'typescript'
import { redactSensitiveText } from '@ai-devflow/shared'
import { codingDigest, type CodingManifest } from '../coding-candidate-workspace'
import type { CodingToolReceipt, NativeCodingSession } from '../native-coding-session'
import { patchReference } from './edit-reference'
import { CodingEditPreconditionError, type Patch } from './exact-patch'
import { eligibleNewTest, testSelection } from './extra-tests'
import { textWrite } from './file-receipt'
import { row } from './public-checks'

type Session = NativeCodingSession
type Edit = { diagnosticCount: number; before: string; after: string }
type Current = { hash: string; bytes: Buffer }
const maxBytes = 32 * 1024

export function developerTest(
  session: Session | undefined,
  path: string,
  base: Pick<CodingManifest, 'files'>,
  size: number,
): session is Session {
  const binding = session?.binding
  return !!(
    session &&
    !session.parent &&
    !session.privateAcceptanceFor &&
    binding?.executionGranted &&
    binding.includeNewTests &&
    path.endsWith('.mjs') &&
    size <= maxBytes &&
    testSelection(binding.context.project.testCommand)?.runner === 'node' &&
    eligibleNewTest(binding.context.project.testCommand, path) &&
    !base.files.some((file) => file.path === path)
  )
}

// The parse probe can succeed even when removing a parenthesis detaches
// an expected value: assert.equal(actual), expected). Only offer a patch
// for an adjacent duplicate in a call statement, with no earlier closing
// group that could change which call owns an argument.
function duplicateCloser(text: string, pos: number) {
  if (text[pos - 1] !== ')' || text[pos] !== ')') return false
  const fixed = text.slice(0, pos) + text.slice(pos + 1)
  const file = ts.createSourceFile('test.mjs', fixed, ts.ScriptTarget.Latest)
  let node: ts.Node | undefined = file
  let statement: ts.ExpressionStatement | undefined
  let closed = false
  while (node) {
    if (ts.isExpressionStatement(node)) statement = node
    if (ts.isCallExpression(node) && node.end === pos) closed = true
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) return false
    node = ts.forEachChild<ts.Node>(node, (child) => (child.pos < pos && child.end >= pos ? child : undefined))
  }
  if (!closed || !statement || !ts.isCallExpression(statement.expression)) return false
  let start = pos - 1
  while (text[start - 1] === ')') start--
  return !text.slice(statement.getStart(file), start).includes(')')
}

function leaf(after: string) {
  if (redactSensitiveText(after).value !== after) return
  return /^[A-Za-z_][A-Za-z0-9_]{0,31}\.([A-Za-z_][A-Za-z0-9_]{0,31})$/u.exec(after)?.[1]
}

function memberEdit(text: string, issues: unknown[]): Edit | undefined {
  const span = row(row(issues[0])?.memberSpan)
  const start = span?.start
  const length = span?.length
  if (
    issues.length < 2 ||
    issues.length > 8 ||
    issues.some((s) => row(s)?.code !== 2339) ||
    typeof start !== 'number' ||
    !Number.isSafeInteger(start) ||
    start < 0 ||
    typeof length !== 'number' ||
    !Number.isSafeInteger(length) ||
    length < 3 ||
    length > 65 ||
    start + length > text.length
  )
    return
  const after = text.slice(start, start + length)
  const before = leaf(after)
  if (!before) return
  return { diagnosticCount: issues.length, before, after }
}

// The parser strips a UTF-8 BOM. The JS checker sees the exact test string.
// Both report 1-based line numbers and UTF-16 columns, never byte offsets.
function plan(path: string, hash: string, text: string, syntax: unknown, types: unknown) {
  const report = row(syntax)
  if (report?.hash !== hash || report.path !== path || report.scope !== 'syntax_only') return
  let edit: Edit | undefined
  let sites: unknown[]
  let offset = 0
  if (report.status === 'syntax_error' && Array.isArray(report.diagnostics)) {
    const first = row(report.diagnostics[0])
    const token = first?.omission
    if (token !== ')') return
    sites = [first]
    edit = { diagnosticCount: 1, before: token, after: '' }
    if (text.startsWith('\uFEFF')) offset = 1
  } else {
    const preview = row(types)
    if (
      report.status !== 'no_syntax_errors' ||
      preview?.scope !== 'test_usage' ||
      preview.hash !== hash ||
      !Array.isArray(preview.issues)
    )
      return
    sites = preview.issues
    edit = memberEdit(text, sites)
    if (!edit) return
  }
  const starts = [offset]
  for (const match of text.matchAll(/\r\n|[\r\n\u2028\u2029]/gu)) starts.push(match.index + match[0].length)
  const positions: number[] = []
  let end = 0
  for (const site of sites) {
    const { line, column } = row(site) ?? {}
    if (
      typeof line !== 'number' ||
      typeof column !== 'number' ||
      !Number.isSafeInteger(line) ||
      !Number.isSafeInteger(column) ||
      column <= 0
    )
      return
    const start = starts[line - 1]
    if (start === undefined) return
    const pos = start + column - 1
    if (pos < end || pos >= (starts[line] ?? text.length) || !text.startsWith(edit.before, pos)) return
    positions.push(pos)
    end = pos + edit.before.length
  }
  if (edit.diagnosticCount === 1 && !duplicateCloser(text, positions[0]!)) return
  return { edit, positions }
}

export function diagnosticEdit(path: string, hash: string, text: string, syntax: unknown, types: unknown) {
  try {
    return plan(path, hash, text, syntax, types)?.edit
  } catch {
    // A failed optional preview must not invalidate a completed write.
    return
  }
}

function matches(input: unknown, edit: Edit) {
  const item = row(input)
  return item?.diagnosticCount === edit.diagnosticCount && item.before === edit.before && item.after === edit.after
}

function confirmed(session: Session, receipt: CodingToolReceipt, path: string) {
  const data = textWrite(session, receipt, path)
  const next = row(data?.nextPatch)
  if (
    !data ||
    !next ||
    !Array.isArray(data.changedPaths) ||
    data.changedPaths.length !== 1 ||
    data.changedPaths[0] !== path ||
    typeof next.hash !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(next.hash) ||
    next.expectedHash !== patchReference(session, path, next.hash)
  )
    return
  // A durable receipt alone does not establish that the developer saw it.
  const message = session.transcript.find((m) => m.role === 'tool' && m.tool_call_id === receipt.id)
  if (message?.role !== 'tool') return
  try {
    const shown = row(JSON.parse(message.content))
    if (
      !shown ||
      shown.revision !== data.revision ||
      JSON.stringify(shown.nextPatch) !== JSON.stringify(next) ||
      JSON.stringify(shown.sourceDiagnostics) !== JSON.stringify(data.sourceDiagnostics) ||
      JSON.stringify(shown.typePreview) !== JSON.stringify(data.typePreview)
    )
      return
  } catch {
    return
  }
  return { data, next }
}

export function diagnosticAdvice(session: Session, receipt: CodingToolReceipt | undefined, path: string) {
  if (!receipt) return
  const next = confirmed(session, receipt, path)?.next
  const edit = row(next?.diagnosticEdit)
  if (!next || !edit || typeof edit.before !== 'string' || typeof edit.after !== 'string') return
  const { before, after, diagnosticCount } = edit
  if (
    typeof diagnosticCount !== 'number' ||
    !Number.isSafeInteger(diagnosticCount) ||
    diagnosticCount < 1 ||
    diagnosticCount > 8 ||
    redactSensitiveText(path).value !== path
  )
    return
  if (diagnosticCount === 1 ? before !== ')' || after !== '' : leaf(after) !== before) return
  return (
    'If this matches the intended test, call apply_patch with exactly ' +
    JSON.stringify({ path, expectedHash: next.expectedHash, before, after, diagnosticCount }) +
    '. This changes only the reported sites. Then run the saved tests.'
  )
}

// This is an explicit patch, never an automatic fix. Recompute every site
// from the current bytes and the latest completed edit on this revision.
export function applyDiagnosticEdit(
  session: Session,
  path: string,
  current: Current,
  patch: Patch,
  base: Pick<CodingManifest, 'files'>,
  revision: string,
) {
  function reject(): never {
    throw new CodingEditPreconditionError('diagnostic')
  }
  if (
    patch.additional !== undefined ||
    patch.beforeRange !== undefined ||
    !developerTest(session, path, base, current.bytes.length) ||
    codingDigest(current.bytes) !== current.hash
  )
    return reject()
  const last = session.toolReceipts
    .slice()
    .reverse()
    .find((r) => {
      const changed = row(r.result)?.changedPaths
      return r.effect === 'write' && Array.isArray(changed) && changed.length > 0
    })
  if (!last) return reject()
  const result = confirmed(session, last, path)
  if (!result || result.next.hash !== current.hash || result.data.revision !== revision) return reject()
  const { sourceDiagnostics, typePreview } = result.data
  if (!Array.isArray(sourceDiagnostics) || sourceDiagnostics.length !== 1) return reject()
  let text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(current.bytes)
  const proposed = plan(path, current.hash, text, sourceDiagnostics[0], typePreview)
  if (!proposed || !matches(result.next.diagnosticEdit, proposed.edit) || !matches(patch, proposed.edit))
    return reject()
  const { edit, positions } = proposed
  for (const pos of positions.reverse())
    text = text.slice(0, pos) + edit.after + text.slice(pos + edit.before.length)
  return text
}
