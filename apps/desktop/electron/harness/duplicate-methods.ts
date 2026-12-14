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

// Keys are local to the comparison. Never include class or member names in
// receipts. Match classes by declared name and occurrence, not line number.
export function duplicateMethods(file: ts.SourceFile) {
  const groups: Groups = new Map()
  const trivia = (node: ts.Node) => file.text.slice(node.getFullStart(), node.getStart(file))
  if (file.isDeclarationFile || /^[ \t]*\/\/\/?[ \t]*@ts-nocheck\b/imu.test(trivia(file))) return groups
  const counts = new Map<string, number>()
  const nodes: ts.Node[] = [file]
  while (nodes.length > 0) {
    const node = nodes.pop()!
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const assigned =
        node.parent && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)
          ? node.parent.name.text
          : ''
      const owner = node.name?.text ?? assigned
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
      nodes.push(child)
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
