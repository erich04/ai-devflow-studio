import ts from 'typescript'
import { redactSecrets } from '@ai-devflow/shared'
import { isCodingTestInput } from '../coding-test-inputs'
import type { CodingFileEntry } from '../coding-candidate-workspace'
import { resolveFile } from './impact'
import { exportsOf, type Baseline } from './entry-points'

type Read = (path: string) => Promise<{ hash: string; bytes: Buffer }>

type ImportedUse = { localModule: string; symbol: string; forwardedExport?: string }

function assertionObjects(source: ts.SourceFile) {
  const receivers = new Set<string>()
  for (const stmt of source.statements) {
    if (
      !ts.isImportDeclaration(stmt) ||
      !ts.isStringLiteral(stmt.moduleSpecifier) ||
      !/^node:assert(?:\/strict)?$/u.test(stmt.moduleSpecifier.text) ||
      !stmt.importClause ||
      stmt.importClause.isTypeOnly
    )
      continue
    const { name, namedBindings } = stmt.importClause
    if (name) receivers.add(name.text)
    if (namedBindings && ts.isNamespaceImport(namedBindings)) receivers.add(namedBindings.name.text)
  }
  return receivers
}

// Only use the actual value in a direct equality check. The expected
// expression, a fixture builder and a similarly named local are not examples.
function assertionInput(call: ts.CallExpression, receivers: Set<string>) {
  const callee = call.expression
  if (
    !ts.isPropertyAccessExpression(callee) ||
    callee.questionDotToken ||
    !ts.isIdentifier(callee.expression) ||
    !receivers.has(callee.expression.text) ||
    !/^(?:equal|strictEqual|deepEqual|deepStrictEqual)$/u.test(callee.name.text)
  )
    return
  const [actual, expected] = call.arguments
  if (
    !actual ||
    !expected ||
    ts.isSpreadElement(expected) ||
    !ts.isCallExpression(actual) ||
    actual.questionDotToken ||
    !ts.isIdentifier(actual.expression)
  )
    return
  return { owner: callee.expression.text, node: actual.expression }
}

// Match an actual call through an imported binding. A local with the same
// name anywhere in this small file is enough to abstain from the hint.
function namedCalls(source: ts.SourceFile, examples = false) {
  const receivers = examples ? assertionObjects(source) : undefined
  const called = new Map<string, { node: ts.Identifier; owner?: string }>(),
    shadowed = new Set<string>()
  const members = new Map<string, Set<string>>()
  function visit(n: ts.Node) {
    if (ts.isCallExpression(n) && !n.questionDotToken) {
      const callee = n.expression
      if (receivers) {
        const input = assertionInput(n, receivers)
        if (input && !called.has(input.node.text)) called.set(input.node.text, input)
      } else if (ts.isIdentifier(callee)) called.set(callee.text, { node: callee })
      else if (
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
  const uses: (ImportedUse & { line: number })[] = [],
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
      let forwardedExport: string | undefined
      if (ts.isImportSpecifier(item)) {
        if (item.isTypeOnly) continue
        forwardedExport = (item.propertyName ?? item.name).text
        if (!forwardedExport) continue
        const call = called.get(local)
        if (call && (!call.owner || !shadowed.has(call.owner)) && safe(forwardedExport)) {
          const line = source.getLineAndCharacterOfPosition(call.node.getStart(source)).line + 1
          uses.push({ localModule, symbol: forwardedExport, line })
        }
        if (uses.length === limit) return { direct: uses, members: [] as ImportedUse[] }
      }
      for (const symbol of members.get(local) ?? []) {
        if (methods.length === limit) break
        if (safe(symbol)) methods.push({ localModule, symbol, ...(forwardedExport && { forwardedExport }) })
      }
    }
  }
  // Reserve the existing direct-import hints before trying forwarded methods.
  return { direct: uses, members: methods.slice(0, limit - uses.length) }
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

// Only offer a location, never source or an assertion. The saved test and the
// disputed call must import the same module. Even a real syntactic call is
// not proof that a branch ran or that the replacement would test the bug.
function hasFunction(source: ts.SourceFile, symbol: string) {
  return source.statements.some((s) => {
    if (!ts.isFunctionDeclaration(s) && !ts.isVariableStatement(s)) return false
    if (
      !s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ||
      s.modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
    )
      return false
    if (ts.isFunctionDeclaration(s)) return !!s.body && s.name?.text === symbol
    return (
      !!(s.declarationList.flags & ts.NodeFlags.Const) &&
      s.declarationList.declarations.some(
        (d) =>
          ts.isIdentifier(d.name) &&
          d.name.text === symbol &&
          !!d.initializer &&
          (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)),
      )
    )
  })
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
  savedControls: readonly string[] = [],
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
  const origins = new Map<string, string | undefined>()
  function warn(symbol: string, path: string) {
    origins.set(symbol, origins.has(symbol) && origins.get(symbol) !== path ? undefined : path)
  }
  async function check(file: string, { localModule, symbol, forwardedExport }: ImportedUse) {
    const name = resolveFile(after, file, localModule, 'unique')
    if (!name || isCodingTestInput(name)) return
    if (!forwardedExport && (await introduced(name, symbol))) {
      warn(symbol, name)
      return
    }
    if (forwardedExport && added(name)) return
    const entry = await parse(name)
    if (!entry) return
    const specifier = forwardedExport ? forwardedNamespace(entry, forwardedExport) : forwardedSymbol(entry, symbol)
    const target = specifier && resolveFile(after, name, specifier, 'unique')
    if (target && (await introduced(target, symbol))) warn(symbol, name)
  }
  // The saved Node plan selects at most eight new files. Give existing
  // direct-import warnings first use of the shared file and byte limits.
  const pending: { file: string; use: ImportedUse }[] = []
  for (const file of tests.filter((p) => !before.has(p)).slice(0, 8)) {
    const tree = await parse(file)
    if (!tree) continue
    const uses = namedCalls(tree)
    for (const use of uses.direct) await check(file, use)
    for (const use of uses.members) pending.push({ file, use })
  }
  for (const { file, use } of pending) await check(file, use)
  const names = [...origins.keys()].slice(0, 4)
  if (!names.length) return
  const publicExamples: { helper: string; test: string; line: number; symbol: string }[] = []
  // Reuse only modules parsed above. Saved controls consume the remaining
  // shared byte and file budget after all existing warnings have priority.
  for (const test of savedControls.slice(0, 4)) {
    if (added(test) || !before.has(test)) continue
    const source = await parse(test).catch(() => undefined)
    if (!source) continue
    for (const { localModule, symbol, line } of namedCalls(source, true).direct) {
      const path = resolveFile(after, test, localModule, 'unique')
      if (!path || resolveFile(before, test, localModule, 'unique') !== path) continue
      const helper = names.find((name) => origins.get(name) === path)
      if (!helper || publicExamples.some((e) => e.helper === helper && e.symbol === symbol)) continue
      const current = cached.get('new:' + path)
      const previous = added(path) ? cached.get('old:' + path) : current
      if (!current || !previous || !hasFunction(current, symbol) || !hasFunction(previous, symbol)) continue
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
