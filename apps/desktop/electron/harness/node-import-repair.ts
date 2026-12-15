import { posix } from 'node:path'
import ts from 'typescript'
import { redactSensitiveText } from '@ai-devflow/shared'
import type { CodingCandidateWorkspace, CodingManifest } from '../coding-candidate-workspace'
import type { CodingCommandReceipt } from '../coding-command-runner'
import type { CodingToolReceipt, NativeCodingSession } from '../native-coding-session'
import { expectedFileDigest, patchReference, visiblePatch } from './edit-reference'
import { observedSource } from './file-receipt'
import { testSelection } from './extra-tests'
import { observedSelection, row, type checks } from './public-checks'

const extensions = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts']
const limit = 32 * 1024

// A module fault in a different test must not get attached to the next
// assertion. Accept only the file result following that process's footer.
function unresolvedTests(output: string) {
  const lines = output.slice(0, 8192).split(/\r?\n/u)
  const reports = new Set<string>()
  let missing = false
  for (const [index, line] of lines.entries()) {
    if (line.startsWith('Error [ERR_MODULE_NOT_FOUND]: Cannot find module ')) missing = true
    if (/^Node\.js v\d+\.\d+\.\d+$/u.test(line)) {
      const path = /^✖ ([\w./-]+\.m[jt]s) \(\d+(?:\.\d+)?ms\)$/u.exec(lines[index + 1] ?? '')?.[1]
      if (missing && path) reports.add(path)
      missing = false
    }
    if (/^[✖✔ℹ﹣]/u.test(line)) missing = false
  }
  return reports
}

function missingImport(path: string, source: string, tree: Pick<CodingManifest, 'files'>) {
  const parsed = ts.createSourceFile(path, source, ts.ScriptTarget.Latest)
  const files = new Set(tree.files.map((file) => file.path))
  let hint: { line: number; extension: string; target: string; token: string } | undefined
  for (const stmt of parsed.statements) {
    if (!ts.isImportDeclaration(stmt) && !ts.isExportDeclaration(stmt)) continue
    if (ts.isImportDeclaration(stmt) ? stmt.importClause?.isTypeOnly : stmt.isTypeOnly) continue
    const specifier = stmt.moduleSpecifier
    if (!specifier) continue
    if (!ts.isStringLiteral(specifier)) return
    const name = specifier.text
    if (!/^\.\.?\//u.test(name)) continue
    // The reporter names the failed file, not the broken import. Any
    // second unresolved local import makes this recommendation ambiguous.
    if (!/^\.\.?\/[\w./-]+$/u.test(name) || name.endsWith('/')) return
    const local = posix.join(posix.dirname(path), name)
    if (local === '..' || local.startsWith('../')) return
    if (files.has(local)) continue
    if (stmt.attributes || posix.extname(name)) return
    const siblings = extensions.filter((ext) => files.has(local + ext))
    const extension = siblings[0]
    if (!extension || siblings.length !== 1) return
    if (hint) return
    const { line } = parsed.getLineAndCharacterOfPosition(specifier.getStart(parsed))
    hint = { target: local + extension, line: line + 1, extension, token: specifier.getText(parsed) }
  }
  return hint
}

// A first-run hint may reuse a simple filename the developer already saw.
// It never resolves a package or reads the proposed dependency from disk.
function simpleImport(before: string, after: string) {
  return (
    /^(['"])\.\/[a-zA-Z0-9_][a-zA-Z0-9_-]{0,79}\1$/u.test(before) &&
    extensions.some((ext) => after === before.slice(0, -1) + ext + before.at(-1)) &&
    redactSensitiveText(after).value === after
  )
}

export function nodeImportEdit(
  session: NativeCodingSession,
  path: string,
  source: string,
  base: Pick<CodingManifest, 'files'>,
  tree: Pick<CodingManifest, 'files'>,
  readable: (path: string) => void,
) {
  try {
    const hint = missingImport(path, source, tree)
    if (!hint) return
    const { target, token: before, extension } = hint
    const after = before.slice(0, -1) + extension + before.at(-1)
    if (!simpleImport(before, after) || source.indexOf(before) !== source.lastIndexOf(before)) return
    readable(target)
    const current = tree.files.find((file) => file.path === target)
    if (!current) return
    if (!observedSource(session, target, current.hash)) {
      // A previous read still identifies a dependency the developer then
      // edited, but cannot attest to a replacement merged by another task.
      const original = base.files.find((file) => file.path === target)
      if (!original || !observedSource(session, target, original.hash)) return
      const reference = patchReference(session, target, current.hash)
      if (expectedFileDigest(session, 'apply_patch', target, reference) !== current.hash) return
    }
    return { before, after }
  } catch {
    // An optional preview cannot turn a persisted edit into a failed write.
    return
  }
}

export function importAdvice(session: NativeCodingSession, receipt: CodingToolReceipt | undefined) {
  const path = receipt?.input.path
  if (
    !receipt ||
    typeof path !== 'string' ||
    !session.binding?.executionGranted ||
    !session.binding.includeNewTests ||
    session.parent ||
    session.privateAcceptanceFor ||
    redactSensitiveText(path).value !== path
  )
    return
  const next = visiblePatch(session, receipt, path)?.next
  const edit = row(next?.importEdit)
  if (!next || !edit || typeof edit.before !== 'string' || typeof edit.after !== 'string') return
  const { before, after } = edit
  if (!simpleImport(before, after)) return
  return {
    next: 'repair_import' as const,
    action:
      'Check the missing extension in your new test. If it targets the module you read, call apply_patch with exactly ' +
      JSON.stringify({ path, expectedHash: next.expectedHash, before, after }) +
      '. Preserve your assertions. Check the test imports and run the saved tests.',
  }
}

// A public spec-reporter line can prompt inspection, never supply a path
// or command. No imports are resolved, executed, or read from disk.
export async function nodeImportHint(
  receipt: Pick<CodingCommandReceipt, 'status' | 'exitCode' | 'phase' | 'plan'>,
  output: string,
  tree: CodingManifest,
  readable: (path: string) => void,
  readTest: CodingCandidateWorkspace['read'],
) {
  const { plan } = receipt
  if (
    receipt.status !== 'failed' ||
    receipt.exitCode !== 1 ||
    receipt.phase !== 'command' ||
    !plan.candidateTests?.length ||
    !plan.selectionDigest ||
    plan.startRevision !== tree.digest
  )
    return
  const suite = testSelection(plan.args[1] ?? '')
  if (suite?.runner !== 'node') return
  const reports = unresolvedTests(output)
  const failed = plan.candidateTests.filter((path) => reports.has(path) && suite.files.includes(path))
  const path = failed[0]
  if (failed.length !== 1 || !path) return
  const test = tree.files.find((file) => file.path === path)
  if (!test || test.size > limit) return
  try {
    readable(path)
    const { hash, bytes } = await readTest(path)
    if (hash !== test.hash || bytes.length !== test.size || bytes.includes(0)) return
    const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const hint = missingImport(path, source, tree)
    if (!hint) return
    readable(hint.target)
    return { index: plan.candidateTests.indexOf(path), line: hint.line, extension: hint.extension }
  } catch {
    // An optional hint must never interfere with reporting the failed run.
    return
  }
}

type Run = ReturnType<typeof checks>[number]

function location(receipts: CodingToolReceipt[], run: Run) {
  if (run.failure !== 'environment') return
  const terminal = observedSelection(receipts, run)
  if (!terminal) return
  const page = row(terminal.result)
  const result = terminal.name === 'read_command' ? row(page?.receipt) : page
  const hint = row(result?.importHint)
  if (!hint || !Array.isArray(result?.candidateTests) || result.exitCode !== 1 || result.phase !== 'command')
    return
  const { index, line, extension } = hint
  if (
    typeof index !== 'number' ||
    !Number.isSafeInteger(index) ||
    typeof line !== 'number' ||
    !Number.isSafeInteger(line) ||
    line < 1 ||
    line > limit ||
    typeof extension !== 'string' ||
    !extensions.includes(extension)
  )
    return
  const file = result.candidateTests[index]
  if (typeof file !== 'string' || !testSelection('node --test ' + file) || !/\.m[jt]s$/u.test(file)) return
  return { file, line, extension, selection: result.selectionDigest }
}

export function importRepair(receipts: CodingToolReceipt[], runs: Run[]) {
  const last = runs.at(-1)
  if (!last) return
  const hint = location(receipts, last)
  if (!hint) return
  let repeats = 1
  // Timings in Node's ordinary output vary on each attempt.
  for (let i = runs.length - 2; i >= 0; i--) {
    const other = runs[i]!
    if (other.digest !== last.digest || JSON.stringify(location(receipts, other)) !== JSON.stringify(hint)) break
    repeats++
  }
  const action =
    (repeats > 1 ? 'The same import is still unresolved. Change the test before running again. ' : '') +
    'Check ' +
    redactSensitiveText(hint.file).value +
    ':' +
    hint.line +
    '. Node ESM needs the full relative filename here. The matching file ends in `' +
    hint.extension +
    '`. Verify the target, then patch the import. Keep the assertions and rerun the saved tests.'
  return { action, repeats }
}
