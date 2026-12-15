import ts from 'typescript'

type Invalid = { token: string; line: number; column: number }

// Compile only literal tokens. Never match inputs or evaluate expressions.
// Both V8 errors and the token text must stay out of receipts.
export function checkLiterals(file: ts.SourceFile) {
  if (file.isDeclarationFile || file.text.length > 32 * 1024) return
  const invalid: Invalid[] = []
  let remaining = 64
  function visit(node: ts.Node): true | undefined {
    if (!ts.isRegularExpressionLiteral(node)) return ts.forEachChild(node, visit)
    const end = node.text.lastIndexOf('/')
    const flags = node.text.slice(end + 1)
    if (--remaining < 0 || end < 1 || end > 2049 || !/^[dgimsuvy]*$/u.test(flags)) return true
    try {
      new RegExp(node.text.slice(1, end), flags)
    } catch (error) {
      if (!(error instanceof SyntaxError)) return true
      const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file))
      invalid.push({ token: node.text, line: line + 1, column: character + 1 })
    }
  }
  // A partial inventory cannot establish which literals were introduced.
  if (!visit(file)) return invalid
}

// Compare occurrences independently of their line numbers. A moved literal
// is pre-existing. A different invalid literal or a new copy is actionable.
export function addedLiteral(current: Invalid[], original: Invalid[]) {
  const counts = new Map<string, number>()
  for (const { token } of original) counts.set(token, (counts.get(token) ?? 0) + 1)
  for (const { token, line, column } of current) {
    const remaining = counts.get(token)
    if (!remaining) return { code: 'invalid_regexp' as const, line, column }
    counts.set(token, remaining - 1)
  }
}
