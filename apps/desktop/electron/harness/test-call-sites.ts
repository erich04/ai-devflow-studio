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
  if (!expected || ts.isSpreadElement(expected)) return
  return comparedCall(actual, owner)
}

function comparedCall(actual: ts.Expression | undefined, owner: string) {
  if (actual && ts.isCallExpression(actual) && !actual.questionDotToken && ts.isIdentifier(actual.expression))
    return { owner, node: actual.expression }
}

function declaredName(n: ts.Node) {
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
    return n.name.text
}

// Identify only the inner calls of explicit Vitest equality chains. Both the
// proposal heuristic and the public hint use these exact syntax nodes. No
// global matcher, local replacement or optional call provides this signal.
export function vitestComparisons(source: ts.SourceFile, publicExamples = false) {
  const bindings = new Set<string>()
  for (const statement of source.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== 'vitest' ||
      statement.importClause?.isTypeOnly
    )
      continue
    const names = statement.importClause?.namedBindings
    if (!names || !ts.isNamedImports(names)) continue
    for (const item of names.elements) {
      if (!item.isTypeOnly && (item.propertyName ?? item.name).text === 'expect') bindings.add(item.name.text)
    }
  }
  const comparisons = new Set<ts.CallExpression>()
  if (!bindings.size) return comparisons
  const candidates = new Map<ts.CallExpression, string>()
  const pending: ts.Node[] = [source]
  while (pending.length) {
    const node = pending.pop()!
    const name = declaredName(node)
    if (name) bindings.delete(name)
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression
      // A mocked module can exercise an unrelated replacement. Keep the
      // warning alone when the saved test includes an explicit mock.
      if (publicExamples && /^(?:mock|doMock|spyOn)$/u.test(method.name.text)) return comparisons
      if (/^(?:skip|todo|fails)$/u.test(method.name.text)) continue
      const call = method.expression
      if (
        !node.questionDotToken &&
        !method.questionDotToken &&
        /^(?:toBe|toEqual|toStrictEqual)$/u.test(method.name.text) &&
        node.arguments.length === 1 &&
        !ts.isSpreadElement(node.arguments[0]!) &&
        ts.isCallExpression(call) &&
        !call.questionDotToken &&
        ts.isIdentifier(call.expression) &&
        (call.arguments.length === 1 || call.arguments.length === 2) &&
        !call.arguments.some(ts.isSpreadElement)
      )
        candidates.set(call, call.expression.text)
    }
    ts.forEachChild(node, (child) => {
      pending.push(child)
    })
  }
  for (const [call, owner] of candidates) if (bindings.has(owner)) comparisons.add(call)
  return comparisons
}

// Match an actual call through an imported binding. A local with the same
// name anywhere in this small file is enough to abstain from the hint.
export function namedCalls(source: ts.SourceFile, mode: 'all' | 'node' | 'vitest' = 'all') {
  const bindings = mode === 'node' ? assertionBindings(source) : undefined
  const comparisons = mode === 'vitest' ? vitestComparisons(source, true) : undefined
  const called = new Map<string, { node: ts.Identifier; owner?: string }>(),
    shadowed = new Set<string>()
  const members = new Map<string, Set<string>>()
  function visit(n: ts.Node) {
    if (ts.isCallExpression(n) && !n.questionDotToken) {
      const callee = n.expression
      if (bindings || comparisons) {
        const input = bindings
          ? assertionInput(n, bindings)
          : comparisons?.has(n) && ts.isIdentifier(callee)
            ? comparedCall(n.arguments[0], callee.text)
            : undefined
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
    const name = declaredName(n)
    if (name) shadowed.add(name)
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

function wrapper(n: ts.Node) {
  return (
    ts.isParenthesizedExpression(n) ||
    ts.isNonNullExpression(n) ||
    ts.isAsExpression(n) ||
    ts.isTypeAssertionExpression(n) ||
    ts.isSatisfiesExpression(n)
  )
}

function ungroup(expression: ts.Expression) {
  while (wrapper(expression)) expression = expression.expression
  return expression
}

type Exported = ts.FunctionDeclaration | ts.Expression

// An exported function declaration is mutable. Drop a name on any possible
// replacement, even in another scope. Property writes do not replace it.
function discardTargets(values: Map<string, Exported>, target: ts.Node) {
  const pending = [target]
  while (pending.length) {
    const item = pending.pop()!
    if (ts.isIdentifier(item)) values.delete(item.text)
    else if (ts.isArrayLiteralExpression(item) || ts.isObjectLiteralExpression(item)) {
      ts.forEachChild(item, (child) => {
        pending.push(child)
      })
    } else if (ts.isShorthandPropertyAssignment(item)) pending.push(item.name)
    else if (ts.isPropertyAssignment(item)) pending.push(item.initializer)
    else if (wrapper(item) || ts.isSpreadElement(item) || ts.isSpreadAssignment(item))
      pending.push(item.expression)
  }
}

// Cache only by immutable parse tree. Repeated public assertions in a saved
// test share one assignment scan of the candidate and original module.
const bySource = new WeakMap<ts.SourceFile, Map<string, Exported>>()
function exportedValue(source: ts.SourceFile, symbol: string) {
  const known = bySource.get(source)
  if (known) return known.get(symbol)
  const values = new Map<string, Exported>()
  for (const s of source.statements) {
    if (!ts.isFunctionDeclaration(s) && !ts.isVariableStatement(s)) continue
    if (
      !s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ||
      s.modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
    )
      continue
    if (ts.isFunctionDeclaration(s)) {
      if (s.body && s.name) values.set(s.name.text, s)
    } else if (s.declarationList.flags & ts.NodeFlags.Const) {
      for (const d of s.declarationList.declarations)
        if (ts.isIdentifier(d.name) && d.initializer) values.set(d.name.text, ungroup(d.initializer))
    }
  }
  const pending: ts.Node[] = [source]
  while (pending.length && values.size) {
    const node = pending.pop()!
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    )
      discardTargets(values, node.left)
    else if (ts.isForOfStatement(node) || ts.isForInStatement(node)) discardTargets(values, node.initializer)
    else if (
      ts.isPostfixUnaryExpression(node) ||
      (ts.isPrefixUnaryExpression(node) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken))
    )
      discardTargets(values, node.operand)
    ts.forEachChild(node, (child) => {
      pending.push(child)
    })
  }
  bySource.set(source, values)
  return values.get(symbol)
}

function callable(value: ReturnType<typeof exportedValue>) {
  return (
    !!value && (ts.isFunctionDeclaration(value) || ts.isArrowFunction(value) || ts.isFunctionExpression(value))
  )
}

// Only offer a location, never source or an assertion. In a module defining
// the new helper, unrelated utilities can consume both slots before a caller.
export function publicCaller(previous: ts.SourceFile, current: ts.SourceFile, symbol: string, helper?: string) {
  const fn = exportedValue(current, symbol)
  if (!callable(fn) || !callable(exportedValue(previous, symbol))) return false
  // A re-exporting facade does not define the implementation locally.
  if (!helper) return true
  const added = exportedValue(current, helper)
  if (added && ts.isIdentifier(added)) {
    if (added.text === symbol) return true
    if (!callable(exportedValue(current, added.text))) return false
  } else if (!callable(added)) return false
  let called = false
  const pending: ts.Node[] = [fn]
  while (pending.length) {
    const node = pending.pop()!
    if (node !== fn && (ts.isFunctionExpression(node) || ts.isClassExpression(node))) continue
    if (declaredName(node) === helper) return false
    if (node !== fn && (ts.isFunctionLike(node) || ts.isClassLike(node))) continue
    if (ts.isCallExpression(node) && !node.questionDotToken) {
      const target = ungroup(node.expression)
      if (ts.isIdentifier(target) && target.text === helper) called = true
    }
    ts.forEachChild(node, (child) => {
      pending.push(child)
    })
  }
  return called
}
