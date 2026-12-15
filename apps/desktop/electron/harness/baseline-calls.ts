import ts from 'typescript'
import { redactSecrets } from '@ai-devflow/shared'
import { isCodingTestInput } from '../coding-test-inputs'
import type { CodingFileEntry } from '../coding-candidate-workspace'
import { resolveFile } from './impact'
import { exportsOf, type Baseline } from './entry-points'

type Read = (path: string) => Promise<{ hash: string; bytes: Buffer }>

type ImportedUse = { localModule: string; symbol: string; namespace?: string }

// Match an actual call through an imported binding. A local with the same
// name anywhere in this small file is enough to abstain from the hint.
function namedCalls(source: ts.SourceFile) {
  const called = new Set<string>(),
    shadowed = new Set<string>()
  const members = new Map<string, Set<string>>()
  function visit(n: ts.Node) {
    if (ts.isCallExpression(n) && !n.questionDotToken) {
      const callee = n.expression
      if (ts.isIdentifier(callee)) called.add(callee.text)
      if (
        ts.isPropertyAccessExpression(callee) &&
        !callee.questionDotToken &&
        ts.isIdentifier(callee.expression)
      ) {
        const local = callee.expression.text
        const methods = members.get(local) ?? new Set()
        methods.add(callee.name.text)
        members.set(local, methods)
      }
    }
    if (
      (ts.isParameter(n) ||
        ts.isBindingElement(n) ||
        ts.isVariableDeclaration(n) ||
        ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isClassLike(n)) &&
      n.name &&
      ts.isIdentifier(n.name)
    )
      shadowed.add(n.name.text)
    ts.forEachChild(n, visit)
  }
  visit(source)
  const uses: ImportedUse[] = [],
    methods: ImportedUse[] = []
  const limit = 16
  const safe = (name: string) => /^[a-zA-Z_]\w{0,63}$/u.test(name) && !redactSecrets(name).redacted
  for (const n of source.statements) {
    if (!ts.isImportDeclaration(n) || !ts.isStringLiteral(n.moduleSpecifier) || n.importClause?.isTypeOnly)
      continue
    const names = n.importClause?.namedBindings
    if (!names) continue
    const localModule = n.moduleSpecifier.text
    for (const item of ts.isNamedImports(names) ? names.elements : [names]) {
      const local = item.name.text
      if (shadowed.has(local)) continue
      let namespace: string | undefined
      if (ts.isImportSpecifier(item)) {
        if (item.isTypeOnly) continue
        namespace = (item.propertyName ?? item.name).text
        if (!namespace) continue
        if (called.has(local) && safe(namespace)) uses.push({ localModule, symbol: namespace })
        if (uses.length === limit) return uses
      }
      for (const symbol of members.get(local) ?? []) {
        if (methods.length === limit) break
        if (safe(symbol)) methods.push({ localModule, symbol, ...(namespace && { namespace }) })
      }
    }
  }
  // Reserve the existing direct-import hints before trying forwarded methods.
  return [...uses, ...methods].slice(0, limit)
}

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
    for (const { localModule, symbol, namespace } of namedCalls(tree)) {
      const name = resolveFile(after, file, localModule)
      if (!name || isCodingTestInput(name)) continue
      if (namespace) {
        if (added(name)) continue
        const entry = await parse(name)
        const specifier = entry && forwardedNamespace(entry, namespace)
        const target = specifier && resolveFile(after, name, specifier)
        if (target && (await introduced(target, symbol))) symbols.add(symbol)
        continue
      }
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
        'A new test calls a newly exported helper. On the original implementation this may throw before the assertion. Exercise an existing public caller on both versions. Assert the required behavior without catching setup errors or branching on API availability.',
    }
}
