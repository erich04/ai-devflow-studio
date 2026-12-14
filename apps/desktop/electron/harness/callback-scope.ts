import ts from 'typescript'

// The parser accepts some constructs that cannot be transformed in the async
// callback used for a fixture. Return only host-produced locations to its author.
// This check does not load the workspace or replace the real baseline run.
export function callbackScopeIssue(file: ts.SourceFile): string | undefined {
  const wrapper = file.statements[0]
  if (
    file.statements.length !== 1 ||
    !wrapper ||
    !ts.isFunctionDeclaration(wrapper) ||
    wrapper.body?.end !== file.text.length
  )
    return 'Keep the variation inside the original callback. Supply statements only and omit the enclosing test.'

  // The wrapper consumes one line, so the zero-based source line is already
  // the one-based callback line in the applied variation.
  const line = (node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line

  function visit(node: ts.Node): string | undefined {
    if (
      ts.isImportDeclaration(node) ||
      ts.isImportEqualsDeclaration(node) ||
      ts.isExportDeclaration(node) ||
      ts.isExportAssignment(node) ||
      (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
    )
      return `Variation callback line ${line(node)} contains a module declaration. Omit static imports, exports and the test wrapper. Use the setup already in scope.`

    if (ts.isBlock(node)) {
      const locals = new Map<string, number>()
      function declare(name: ts.BindingName): string | undefined {
        if (ts.isIdentifier(name)) {
          const previous = locals.get(name.text)
          if (previous !== undefined)
            return `Variation callback line ${line(name)} repeats a local already declared on line ${previous}. Reuse it or choose a fresh name for the new invocation.`
          locals.set(name.text, line(name))
        } else {
          for (const element of name.elements) {
            if (ts.isOmittedExpression(element)) continue
            const conflict = declare(element.name)
            if (conflict) return conflict
          }
        }
      }
      for (const statement of node.statements) {
        if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.BlockScoped)) continue
        for (const declaration of statement.declarationList.declarations) {
          const conflict = declare(declaration.name)
          if (conflict) return conflict
        }
      }
    }
    return ts.forEachChild(node, visit)
  }
  return visit(wrapper.body)
}
