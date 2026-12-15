// Static call sites shared by the baseline warning and saved public examples.
// No module loading, path resolution or source reads happen here.
import ts from 'typescript'
import { redactSecrets } from '@ai-devflow/shared'

export type ImportedUse = { localModule: string; symbol: string; forwardedExport?: string }

const equality = /^(?:equal|strictEqual|deepEqual|deepStrictEqual)$/u

function assertionBindings(source: ts.SourceFile) {
  const receivers = new Set<string>(),
    functions = new Set<string>()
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
    if (!namedBindings) continue
    if (ts.isNamespaceImport(namedBindings)) receivers.add(namedBindings.name.text)
    else
      for (const item of namedBindings.elements) {
        if (item.isTypeOnly) continue
        const imported = (item.propertyName ?? item.name).text
        if (imported === 'strict') receivers.add(item.name.text)
        if (equality.test(imported)) functions.add(item.name.text)
      }
  }
  return { receivers, functions }
}

// Only use the actual value in a direct equality check. The expected
// expression, a fixture builder and a similarly named local are not examples.
function assertionInput(call: ts.CallExpression, bindings: ReturnType<typeof assertionBindings>) {
  const callee = call.expression
  let owner: string
  if (ts.isIdentifier(callee) && bindings.functions.has(callee.text)) owner = callee.text
  else if (
    ts.isPropertyAccessExpression(callee) &&
    !callee.questionDotToken &&
    ts.isIdentifier(callee.expression) &&
    bindings.receivers.has(callee.expression.text) &&
    equality.test(callee.name.text)
  )
    owner = callee.expression.text
  else return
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
  return { owner, node: actual.expression }
}

// Match an actual call through an imported binding. A local with the same
// name anywhere in this small file is enough to abstain from the hint.
export function namedCalls(source: ts.SourceFile, mode: 'all' | 'compared' = 'all') {
  const bindings = mode === 'compared' ? assertionBindings(source) : undefined
  const called = new Map<string, { node: ts.Identifier; owner?: string }>(),
    shadowed = new Set<string>()
  const members = new Map<string, Set<string>>()
  function visit(n: ts.Node) {
    if (ts.isCallExpression(n) && !n.questionDotToken) {
      const callee = n.expression
      if (bindings) {
        const input = assertionInput(n, bindings)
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
        if (uses.length === limit) return { direct: uses, members: [] as ImportedUse[], limited: true }
      }
      for (const symbol of members.get(local) ?? []) {
        if (methods.length === limit) break
        if (safe(symbol)) methods.push({ localModule, symbol, ...(forwardedExport && { forwardedExport }) })
      }
    }
  }
  // Reserve the existing direct-import hints before trying forwarded methods.
  return {
    direct: uses,
    members: methods.slice(0, limit - uses.length),
    limited: uses.length + methods.length >= limit,
  }
}

// Only offer a location, never source or an assertion. The saved test and the
// disputed call must import the same module. Even a real syntactic call is
// not proof that a branch ran or that the replacement would test the bug.
export function hasFunction(source: ts.SourceFile, symbol: string) {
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
