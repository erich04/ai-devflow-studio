import ts from 'typescript'

type Point = { line: number; column: number }
type Body = Point & { suppressed: boolean }
type Groups = Map<string, Map<string, Body[]>>

function methodKey(member: ts.MethodDeclaration) {
  let name: ts.PropertyName | ts.Expression = member.name
  if (ts.isComputedPropertyName(name)) {
    // The expression [x] can resolve to anything. ['x'] has a fixed name.
    if (!ts.isStringLiteralLike(name.expression) && !ts.isNumericLiteral(name.expression)) return
    name = name.expression
  }
  if (
    !ts.isIdentifier(name) &&
    !ts.isPrivateIdentifier(name) &&
    !ts.isStringLiteralLike(name) &&
    !ts.isNumericLiteral(name)
  )
    return
  const isStatic = member.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)
  return JSON.stringify([!!isStatic, ts.isPrivateIdentifier(name), name.text])
}

// Keep the enclosing declarations in the comparison only. Identifiers
// never enter a receipt. Reopened namespaces share the same path.
function declarationName(node: ts.Node) {
  if (ts.isMethodDeclaration(node)) return methodKey(node) ?? ''
  if (ts.isModuleDeclaration(node)) return node.name.text
  if (ts.isClassLike(node) || ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node))
    return node.name?.text ?? ''
  if (ts.isArrowFunction(node)) return ''
  if (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) {
    if (ts.isIdentifier(node.name) || ts.isPrivateIdentifier(node.name) || ts.isStringLiteralLike(node.name))
      return node.name.text
  }
}

type Scope = { kind: ts.SyntaxKind; name: string; parent: Scope | undefined }

function ownerPath(scope?: Scope) {
  const path = []
  for (let at = scope; at; at = at.parent) path.push([at.kind, at.name])
  return JSON.stringify(path)
}

export function duplicateMethods(file: ts.SourceFile) {
  const groups: Groups = new Map()
  const trivia = (node: ts.Node) => file.text.slice(node.getFullStart(), node.getStart(file))
  if (file.isDeclarationFile || /^[ \t]*\/\/\/?[ \t]*@ts-nocheck\b/imu.test(trivia(file))) return groups
  const counts = new Map<string, number>()
  const nodes: { node: ts.Node; parent: Scope | undefined }[] = [{ node: file, parent: undefined }]
  while (nodes.length > 0) {
    const { node, parent } = nodes.pop()!
    const name = declarationName(node)
    const scope = name === undefined ? parent : { kind: node.kind, name, parent }
    if (ts.isClassLike(node)) {
      const owner = ownerPath(scope)
      const occurrence = counts.get(owner) ?? 0
      counts.set(owner, occurrence + 1)
      const methods = new Map<string, Body[]>()
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member) || !member.body) continue
        const key = methodKey(member)
        if (!key) continue
        const p = file.getLineAndCharacterOfPosition(member.name.getStart(file))
        const bodies = methods.get(key) ?? []
        const suppressed =
          /(?:^|\n)[ \t]*(?:\/\/\/?|\/\*)[ \t]*@ts-(?:ignore|expect-error)\b[^\n]*\n[ \t]*$/u.test(trivia(member))
        bodies.push({ line: p.line + 1, column: p.character + 1, suppressed })
        methods.set(key, bodies)
      }
      for (const [key, bodies] of methods)
        if (bodies.length < 2 || bodies.every((b) => b.suppressed)) methods.delete(key)
      if (methods.size) groups.set(JSON.stringify([owner, occurrence]), methods)
    }
    ts.forEachChild(node, (child) => {
      nodes.push({ node: child, parent: scope })
    })
  }
  return groups
}

export function addedBody(current: Groups, previous?: Groups) {
  const point = ({ line, column }: Point) => ({ line, column })
  for (const [owner, methods] of current) {
    for (const [key, bodies] of methods) {
      const existing = previous?.get(owner)?.get(key)?.length ?? 1
      if (bodies.length > existing)
        return {
          first: point(bodies[0]!),
          second: point(bodies[existing]!),
          action:
            'Two method bodies in one class. Keep one implementation. Use bodyless signatures for overloads.',
        }
    }
  }
}
