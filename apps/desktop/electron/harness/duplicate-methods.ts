import ts from 'typescript'

// Class members with a fixed identifier can have many signatures but only one body.
// Avoid computed keys, declarations without bodies, accessor pairs and JS semantics.
// Return only positions, never the name, body or raw compiler messages.
export function duplicateMethod(file: ts.SourceFile) {
  const trivia = (node: ts.Node) => file.text.slice(node.getFullStart(), node.getStart(file))
  if (file.isDeclarationFile || /@ts-nocheck\b/iu.test(trivia(file))) return
  const position = (name: ts.Node) => {
    const p = file.getLineAndCharacterOfPosition(name.getStart(file))
    return { line: p.line + 1, column: p.character + 1 }
  }
  const nodes: ts.Node[] = [file]
  while (nodes.length > 0) {
    const node = nodes.pop()!
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const first = new Map<string, ts.Node>()
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member) || !member.body || !ts.isIdentifier(member.name)) continue
        if (/@ts-(ignore|expect-error)\b/iu.test(trivia(member))) continue
        const isStatic = member.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword)
        const key = (isStatic ? 'static:' : 'instance:') + member.name.text
        const previous = first.get(key)
        if (previous)
          return {
            first: position(previous),
            second: position(member.name),
            action:
              'Two method bodies in one class. Keep one implementation. Use bodyless signatures for overloads.',
          }
        first.set(key, member.name)
      }
    }
    ts.forEachChild(node, (child) => {
      nodes.push(child)
    })
  }
}
