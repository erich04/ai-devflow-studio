import ts from 'typescript'
import { isCodingTestInput } from '../coding-test-inputs'
import type { CodingFileEntry } from '../coding-candidate-workspace'
import { resolveFile } from './impact'
import { exportsOf, type Baseline } from './entry-points'
import { publicCaller, namedCalls, type ImportedUse } from './test-call-sites'
import { hasMock } from './test-assertions'

type Read = (path: string) => Promise<{ hash: string; bytes: Buffer }>

// Recognize one unchanged public facade. Never run an import or guess the
// module from a property name, a computed expression or a mutable binding.
function forwardedNamespace(file: ts.SourceFile, name: string) {
  for (const s of file.statements) {
    if (
      ts.isExportDeclaration(s) &&
      !s.isTypeOnly &&
      s.moduleSpecifier &&
      ts.isStringLiteral(s.moduleSpecifier) &&
      s.exportClause &&
      ts.isNamespaceExport(s.exportClause) &&
      s.exportClause.name.text === name
    )
      return s.moduleSpecifier.text
    if (
      !ts.isVariableStatement(s) ||
      !(s.declarationList.flags & ts.NodeFlags.Const) ||
      !s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    )
      continue
    for (const d of s.declarationList.declarations) {
      if (
        !ts.isIdentifier(d.name) ||
        d.name.text !== name ||
        !d.initializer ||
        !ts.isAwaitExpression(d.initializer)
      )
        continue
      const call = d.initializer.expression
      if (
        !ts.isCallExpression(call) ||
        call.expression.kind !== ts.SyntaxKind.ImportKeyword ||
        call.arguments.length !== 1
      )
        continue
      const path = call.arguments[0]!
      if (ts.isStringLiteral(path)) return path.text
    }
  }
}

// Explicit exports outrank every star. An unresolved name behind several
// stars is not sufficient evidence of a dependency on any one of them.
function forwardedSymbol(tree: ts.SourceFile, symbol: string) {
  if (exportsOf(tree).has(symbol)) return
  const stars: string[] = []
  for (const item of tree.statements) {
    if (!ts.isExportDeclaration(item) || item.isTypeOnly) continue
    const path =
      item.moduleSpecifier && ts.isStringLiteral(item.moduleSpecifier) ? item.moduleSpecifier.text : undefined
    if (!item.exportClause) {
      if (path) stars.push(path)
      continue
    }
    if (ts.isNamespaceExport(item.exportClause)) {
      if (item.exportClause.name.text === symbol) return
      continue
    }
    const explicit = item.exportClause.elements.find((e) => e.name.text === symbol)
    if (explicit) return explicit.isTypeOnly || explicit.propertyName ? undefined : path
  }
  if (stars.length === 1 && !tree.text.includes(symbol)) return stars[0]
}

// Resolve plain relative module paths only. Query strings, escapes and
// fragments can make a normalized filesystem path disagree with the loader.
const localPath = (specifier: string) => /^\.\.?\/[\w./-]{1,240}$/u.test(specifier)

// Fresh test files often invoke a new helper directly. A crash on the original
// code is different from an assertion failure. This is only a hint. Never run
// generated code, change the test plan, or refuse a submission based on it.
export async function baselineCallWarning(
  base: Baseline,
  files: readonly CodingFileEntry[],
  read: Read,
  readable: (file: string) => void,
  changed: string[],
  savedControls: readonly string[] = [],
  runner: 'node' | 'vitest' = 'node',
) {
  const tests = changed.filter((p) => isCodingTestInput(p) && /\.[cm]?[jt]sx?$/u.test(p))
  if (!tests.length) return
  const before = new Map(base.files.map((f) => [f.path, f]))
  const after = new Map(files.map((f) => [f.path, f]))
  const cached = new Map<string, ts.SourceFile>()
  let budget = 768 * 1024,
    remainingFiles = 14
  async function parse(file: string, original = false) {
    const meta = (original ? before : after).get(file)
    if (!meta || !/\.[cm]?[jt]sx?$/u.test(file)) return
    const key = (original ? 'old:' : 'new:') + file
    const known = cached.get(key)
    if (known) return known
    if (meta.size > budget || remainingFiles === 0) return
    try {
      readable(file)
    } catch {
      return
    }
    remainingFiles--
    budget -= meta.size
    const input = original ? { hash: meta.hash, bytes: await base.blob(meta.hash) } : await read(file)
    if (input.hash !== meta.hash || input.bytes.length !== meta.size || input.bytes.includes(0)) return
    const tree = ts.createSourceFile(file, input.bytes.toString('utf8'), ts.ScriptTarget.Latest, false)
    cached.set(key, tree)
    return tree
  }
  const added = (p: string) => before.get(p)?.hash !== after.get(p)?.hash
  async function introduced(p: string, symbol: string) {
    if (!added(p) || isCodingTestInput(p)) return false
    const current = await parse(p)
    if (!current || !exportsOf(current).has(symbol)) return false
    if (!before.has(p)) return true
    const old = await parse(p, true)
    return (
      !!old &&
      !old.text.includes(symbol) &&
      !old.statements.some((s) => ts.isExportDeclaration(s) && !s.exportClause)
    )
  }
  const symbols = new Set<string>()
  const localHelpers = new Set<string>()
  // Track even unresolved or unreadable imports. A second use must not make
  // the first module look unique just because we ran out of parse budget.
  const origins = new Map<string, string | undefined>()
  async function check(file: string, { localModule, symbol, forwardedExport }: ImportedUse) {
    const name = resolveFile(after, file, localModule, 'unique')
    if (savedControls.length) {
      const stable = localPath(localModule) && name && name === resolveFile(before, file, localModule, 'unique')
      const conflict = origins.has(symbol) && origins.get(symbol) !== name
      origins.set(symbol, stable && !conflict ? name : undefined)
    }
    if (!name || isCodingTestInput(name)) return
    if (!forwardedExport && (await introduced(name, symbol))) {
      symbols.add(symbol)
      localHelpers.add(symbol)
      return
    }
    if (forwardedExport && added(name)) return
    const entry = await parse(name)
    if (!entry) return
    const specifier = forwardedExport ? forwardedNamespace(entry, forwardedExport) : forwardedSymbol(entry, symbol)
    const target = specifier && resolveFile(after, name, specifier, 'unique')
    if (target && (await introduced(target, symbol))) {
      symbols.add(symbol)
      if (!localPath(specifier)) origins.set(symbol, undefined)
    }
  }
  // The saved plan selects at most eight new files. Give existing
  // direct-import warnings first use of the shared file and byte limits.
  const pending: { file: string; use: ImportedUse }[] = []
  const additions = tests.filter((p) => !before.has(p))
  let partial = additions.length > 8
  for (const file of additions.slice(0, 8)) {
    const tree = await parse(file)
    if (!tree) {
      partial = true
      continue
    }
    const uses = namedCalls(tree, runner === 'vitest' ? 'vitest-new' : 'all')
    if (uses.limited || (runner === 'vitest' && hasMock(tree))) partial = true
    for (const use of uses.direct) await check(file, use)
    for (const use of uses.members) pending.push({ file, use })
  }
  for (const { file, use } of pending) await check(file, use)
  const names = [...symbols].slice(0, 4)
  if (!names.length) return
  const publicExamples: { helper: string; test: string; line: number; symbol: string }[] = []
  // A shared entry point does not identify which of several new helpers
  // is relevant. Keep the warning alone in either direction of ambiguity.
  const unique = new Map<string, string | undefined>()
  for (const helper of symbols) {
    const path = origins.get(helper)
    if (path) unique.set(path, unique.has(path) ? undefined : helper)
  }
  // Use the remaining shared file and byte budget only after checking
  // every selected new test. Failure to read a control cannot erase a warning.
  const canLocate = !partial && [...unique.values()].some((helper) => helper && names.includes(helper))
  for (const test of canLocate ? savedControls.slice(0, 4) : []) {
    if (added(test) || !before.has(test)) continue
    const source = await parse(test).catch(() => undefined)
    if (!source || (runner === 'vitest' && hasMock(source))) continue
    for (const { localModule, symbol, line } of namedCalls(source, runner).direct) {
      if (!localPath(localModule)) continue
      const path = resolveFile(after, test, localModule, 'unique')
      if (!path || resolveFile(before, test, localModule, 'unique') !== path) continue
      const helper = unique.get(path)
      if (
        !helper ||
        !names.includes(helper) ||
        publicExamples.some((e) => e.helper === helper && e.symbol === symbol)
      )
        continue
      const current = cached.get('new:' + path)
      const previous = added(path) ? await parse(path, true).catch(() => undefined) : current
      if (
        !current ||
        !previous ||
        !publicCaller(previous, current, symbol, localHelpers.has(helper) ? helper : undefined)
      )
        continue
      publicExamples.push({ helper, test, line, symbol })
      if (publicExamples.length === 2) break
    }
    if (publicExamples.length === 2) break
  }
  return {
    symbols: names,
    ...(publicExamples.length && { publicExamples }),
    action:
      'A new test calls a newly exported helper. On the original implementation this may throw before the assertion. Exercise an existing public caller on both versions. Assert the required behavior without catching setup errors or branching on API availability.' +
      (publicExamples.length
        ? ' Inspect publicExamples for calls from that module compared in saved tests. Verify relevance before reusing a call.'
        : ''),
  }
}
