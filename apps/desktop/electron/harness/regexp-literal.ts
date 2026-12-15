import ts from 'typescript'

// TypeScript can parse a literal that the host rejects at module load.
// Only compile the literal token. Never match input, evaluate expressions,
// or expose V8's error (it includes the entire pattern).
export function checkLiterals(file: ts.SourceFile) {
  if (file.isDeclarationFile || file.text.length > 32 * 1024) return
  let remaining = 64
  let complete = true
  const visit = (node: ts.Node): { line: number; column: number; code: 'invalid_regexp' } | undefined => {
    if (!ts.isRegularExpressionLiteral(node)) return ts.forEachChild(node, visit)
    const end = node.text.lastIndexOf('/')
    const flags = node.text.slice(end + 1)
    if (--remaining < 0 || end < 1 || end > 2049 || !/^[dgimsuvy]*$/u.test(flags)) {
      complete = false
      return
    }
    try {
      new RegExp(node.text.slice(1, end), flags)
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        complete = false
        return
      }
      const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file))
      return { line: line + 1, column: character + 1, code: 'invalid_regexp' }
    }
  }
  const issue = visit(file)
  return issue ?? (complete ? null : undefined)
}
