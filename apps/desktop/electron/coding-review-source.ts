import ts from 'typescript'
import { inspectHighConfidenceOutboundSecrets, redactSensitiveText } from '@ai-devflow/shared'

/** A read-only view, never an edit input. A slash-delimited expression can
 * look like a local path to the prose filter. Display parsed literals with
 * separate pattern and flags, then run the same redaction on the entire view.
 * Do not load project code, imports, plugins or configuration. */
export function reviewSource(path: string, source: string) {
  const safe = redactSensitiveText(source)
  const standard = { value: safe.value, masked: safe.redacted, regexLiterals: false }
  if (
    !safe.redacted ||
    safe.matches.some((x) => x !== 'local_absolute_path') ||
    !/\.(?:[cm]?[jt]s|[jt]sx)$/iu.test(path) ||
    Buffer.byteLength(source) > 1024 * 1024 ||
    inspectHighConfidenceOutboundSecrets(source).matchCount
  )
    return standard
  try {
    const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false)
    const transformed: string[] = []
    let from = 0
    function visit(node: ts.Node): void {
      if (!ts.isRegularExpressionLiteral(node)) {
        ts.forEachChild(node, visit)
        return
      }
      const start = node.getStart(tree)
      const token = source.slice(start, node.end)
      // Only a delimiter pair. Embedded, escaped or path-like slashes
      // and undecodable syntax follow ordinary redaction.
      const match = /^\/([^/\r\n]+)\/([dgimsuvy]*)$/u.exec(token)
      if (!match || !redactSensitiveText(token).redacted || !/[\\^[({$]/u.test(match[1]!)) return
      transformed.push(source.slice(from, start), '⟦RegExp ', match[1]!, ' · flags=', match[2]!, '⟧')
      from = node.end
    }
    visit(tree)
    if (!from) return standard
    transformed.push(source.slice(from))
    const result = redactSensitiveText(transformed.join(''))
    return { value: result.value, masked: result.redacted, regexLiterals: true }
  } catch {
    return standard
  }
}
