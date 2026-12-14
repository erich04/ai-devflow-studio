import ts from 'typescript'
import { redactSecrets } from '@ai-devflow/shared'
import { isCodingTestInput } from '../coding-test-inputs'
import type { CodingFileEntry } from '../coding-candidate-workspace'
import { resolveFile } from './impact'
import { exportsOf, type Baseline } from './entry-points'

type Read = (path: string) => Promise<{ hash: string; bytes: Buffer }>
function namedCalls(source: ts.SourceFile) {
  const called = new Set<string>(),
    shadowed = new Set<string>()
  function visit(n: ts.Node) {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) called.add(n.expression.text)
    if (
      (ts.isParameter(n) ||
        ts.isBindingElement(n) ||
        ts.isVariableDeclaration(n) ||
        ts.isFunctionDeclaration(n)) &&
      n.name &&
      ts.isIdentifier(n.name)
    )
      shadowed.add(n.name.text)
    ts.forEachChild(n, visit)
  }
  visit(source)
  const uses: { localModule: string; symbol: string }[] = []
  for (const n of source.statements) {
    if (!ts.isImportDeclaration(n) || !ts.isStringLiteral(n.moduleSpecifier) || n.importClause?.isTypeOnly)
      continue
    const names = n.importClause?.namedBindings
    if (!names || !ts.isNamedImports(names)) continue
    for (const item of names.elements) {
      const local = item.name.text,
        symbol = (item.propertyName ?? item.name).text
      if (
        !item.isTypeOnly &&
        called.has(local) &&
        !shadowed.has(local) &&
        /^[a-zA-Z_]\w{0,63}$/u.test(symbol) &&
        !redactSecrets(symbol).redacted
      )
        uses.push({ localModule: n.moduleSpecifier.text, symbol })
    }
  }
  return uses
}

// Fresh test files often invoke a new helper directly. A crash on the original
// code is different from an assertion failure. This is only a hint. Never run
// generated code, change the test plan, or refuse a submission based on it.
export async function baselineCallWarning(
  base: Baseline,
  files: readonly CodingFileEntry[],
  read: Read,
  readable: (file: string) => void,
  changed: string[],
) {
  const tests = changed.filter((p) => isCodingTestInput(p) && /\.[cm]?[jt]sx?$/u.test(p))
  if (!tests.length) return
  const before = new Map(base.files.map((f) => [f.path, f]))
  const after = new Map(files.map((f) => [f.path, f]))
  const cached = new Map<string, ts.SourceFile>()
  let budget = 768 * 1024
  async function parse(file: string, original = false) {
    const meta = (original ? before : after).get(file)
    if (!meta || !/\.[cm]?[jt]sx?$/u.test(file)) return
    const key = (original ? 'old:' : 'new:') + file
    const known = cached.get(key)
    if (known) return known
    if (meta.size > budget || cached.size >= 14) return
    try {
      readable(file)
    } catch {
      return
    }
    budget -= meta.size
    const input = original ? { hash: meta.hash, bytes: await base.blob(meta.hash) } : await read(file)
    if (input.hash !== meta.hash || input.bytes.includes(0)) return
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
  for (const file of tests.slice(0, 2)) {
    if (before.has(file)) continue
    const tree = await parse(file)
    if (!tree) continue
    for (const { localModule, symbol } of namedCalls(tree).slice(0, 16)) {
      const name = resolveFile(after, file, localModule)
      if (!name || isCodingTestInput(name)) continue
      if (await introduced(name, symbol)) {
        symbols.add(symbol)
        continue
      }
      const barrel = await parse(name)
      for (const n of barrel?.statements ?? []) {
        if (
          !ts.isExportDeclaration(n) ||
          n.isTypeOnly ||
          !n.moduleSpecifier ||
          !ts.isStringLiteral(n.moduleSpecifier)
        )
          continue
        if (
          n.exportClause &&
          (!ts.isNamedExports(n.exportClause) ||
            !n.exportClause.elements.some((e) => e.name.text === symbol && !(e.propertyName || e.isTypeOnly)))
        )
          continue
        const target = resolveFile(after, name, n.moduleSpecifier.text)
        if (target && (await introduced(target, symbol))) {
          symbols.add(symbol)
          break
        }
      }
    }
  }
  if (symbols.size)
    return {
      symbols: [...symbols].slice(0, 4),
      action:
        'A new test calls a newly exported helper. On the original implementation this may throw before the assertion. Prefer a public caller that already exists. Check the wrong result on the original and the correct result after the fix. A missing function alone does not show the bug. Keep separate API coverage if required.',
    }
}
