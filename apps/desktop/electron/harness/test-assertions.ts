import ts from 'typescript'

export function declaredName(n: ts.Node) {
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

function member(expr: ts.Expression) {
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text
  if (ts.isElementAccessExpression(expr) && ts.isStringLiteralLike(expr.argumentExpression))
    return expr.argumentExpression.text
}

// File-level abstention. Vitest hoists mocks, including those written after
// the comparison, so a preceding line is not enough to establish a real call.
export function hasMock(source: ts.SourceFile) {
  function visit(n: ts.Node): true | undefined {
    if (ts.isCallExpression(n) && /^(?:mock|doMock|spyOn)$/u.test(member(n.expression) ?? '')) return true
    return ts.forEachChild(n, visit)
  }
  return visit(source) === true
}

// Inspect the registration chain, including it.skip.each(rows)(...) and
// describe.runIf(condition)(...). Never evaluate a condition.
export function conditionalTest(call: ts.CallExpression) {
  let expr: ts.Expression = call.expression
  for (let i = 0; i < 16; i++) {
    if (ts.isCallExpression(expr) || ts.isParenthesizedExpression(expr)) expr = expr.expression
    else if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      if (/^(?:skip|todo|fails|skipIf|runIf)$/u.test(member(expr) ?? '')) return true
      expr = expr.expression
    } else return false
  }
  return true
}

function equalityTarget(node: ts.CallExpression) {
  if (node.questionDotToken || node.arguments.length !== 1 || ts.isSpreadElement(node.arguments[0]!)) return
  const method = node.expression
  if (
    !ts.isPropertyAccessExpression(method) ||
    method.questionDotToken ||
    !/^(?:toBe|toEqual|toStrictEqual)$/u.test(method.name.text)
  )
    return
  const call = method.expression
  if (
    ts.isCallExpression(call) &&
    !call.questionDotToken &&
    ts.isIdentifier(call.expression) &&
    (call.arguments.length === 1 || call.arguments.length === 2) &&
    !call.arguments.some(ts.isSpreadElement)
  )
    return { call, owner: call.expression.text }
}

type Scope = { parent?: Scope; locals: Set<string> }

// Declarations in a callback can hide the import even when they follow
// its use. A sibling callback cannot. Conservatively treat blocks within
// one function as a single scope. No symbol resolution or module loading.
export function vitestComparisons(source: ts.SourceFile) {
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
  const candidates: { call: ts.CallExpression; owner: string; scope: Scope }[] = []
  function visit(node: ts.Node, scope: Scope) {
    const inner =
      ts.isFunctionLike(node) || ts.isClassLike(node) ? { parent: scope, locals: new Set<string>() } : scope
    const name = declaredName(node)
    if (name && bindings.has(name)) {
      const owner = ts.isFunctionExpression(node) || ts.isClassExpression(node) ? inner : scope
      owner.locals.add(name)
    }
    if (ts.isCallExpression(node)) {
      if (conditionalTest(node)) return
      const target = equalityTarget(node)
      if (target && bindings.has(target.owner)) candidates.push({ ...target, scope })
    }
    ts.forEachChild(node, (child) => visit(child, inner))
  }
  visit(source, { locals: new Set() })
  for (const { call, owner, scope } of candidates) {
    let frame: Scope | undefined = scope
    while (frame && !frame.locals.has(owner)) frame = frame.parent
    if (!frame) comparisons.add(call)
  }
  return comparisons
}
