import ts from 'typescript'
import { duplicateMethod } from './harness/duplicate-methods'

/** Parse only the bytes owned by this edit. Never load project configuration,
 * resolve imports or execute candidate code. This is advisory, not test evidence. */
export function codingSourceDiagnostics(path: string, bytes: Buffer, hash: string) {
  return parseSource(path, bytes, hash)
}

// Reuse the parser's in-memory tree. Structural findings stay separate from
// syntax and cannot grant a type check, a test pass or delivery.
export function reviewCodingSource(path: string, bytes: Buffer, hash: string) {
  let pair: ReturnType<typeof duplicateMethod>
  const typescript = /\.(?:[cm]?ts|tsx)$/iu.test(path) && !/\.d\.[cm]?ts$/iu.test(path)
  const syntax = parseSource(path, bytes, hash, typescript ? {
    before: [() => file => {
      try { pair = duplicateMethod(file) } catch { /* Optional review cannot suppress parser diagnostics. */ }
      return file
    }],
  } : undefined)
  const duplicate = pair && syntax?.status === 'no_syntax_errors' ? { path, hash, ...pair } : undefined
  return { syntax, duplicate }
}

function parseSource(path: string, bytes: Buffer, hash: string, transformers?: ts.CustomTransformers) {
  if (!/\.(?:[cm]?[jt]s|[jt]sx)$/iu.test(path)) return undefined
  const identity = { path, hash, scope: 'syntax_only' as const, parser: `typescript-${ts.version}` }
  if (bytes.length > 1024 * 1024) return { ...identity, status: 'not_checked', reason: 'size_limit' }
  let source: string
  try {
    if (bytes.includes(0)) return { ...identity, status: 'not_checked', reason: 'binary_or_non_utf8' }
    source = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch { return { ...identity, status: 'not_checked', reason: 'binary_or_non_utf8' } }
  try {
    const result = ts.transpileModule(source, { fileName: path, reportDiagnostics: true, ...(transformers && { transformers }),
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve, experimentalDecorators: true } })
    const errors = (result.diagnostics ?? []).filter(item => item.category === ts.DiagnosticCategory.Error)
    // Raw parser messages can contain source text. Only host-produced locations
    // and numeric codes leave this helper, including on unexpected parser faults.
    const diagnostics = errors.slice(0, 8).map(item => {
      const location = item.file?.getLineAndCharacterOfPosition(item.start ?? 0)
      return { code: item.code, line: (location?.line ?? 0) + 1, column: (location?.character ?? 0) + 1 }
    })
    return { ...identity, status: errors.length ? 'syntax_error' : 'no_syntax_errors', diagnostics, totalDiagnostics: errors.length }
  } catch { return { ...identity, status: 'not_checked', reason: 'parser_unavailable' } }
}
