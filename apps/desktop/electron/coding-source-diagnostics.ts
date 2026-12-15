import ts from 'typescript'
import { checkLiterals } from './harness/regexp-literal'
import { addedBody, duplicateMethods } from './harness/duplicate-methods'

/** Parse only the bytes owned by this edit. Never load project configuration,
 * resolve imports or execute candidate code. This is advisory, not test evidence. */
export function codingSourceDiagnostics(path: string, bytes: Buffer, hash: string) {
  return parseSource(path, bytes, hash)
}

// Reuse the parser's in-memory tree. Structural findings stay separate from
// syntax and cannot grant a type check, a test pass or delivery.
function inspect(path: string, bytes: Buffer, hash: string, nodeLiterals = false) {
  let groups: ReturnType<typeof duplicateMethods> | undefined
  const typescript = /\.(?:[cm]?ts|tsx)$/iu.test(path) && !/\.d\.[cm]?ts$/iu.test(path)
  let literal: ReturnType<typeof checkLiterals>
  const parsed = parseSource(path, bytes, hash, typescript || nodeLiterals ? {
    before: [() => file => {
      if (typescript) {
        try { groups = duplicateMethods(file) } catch { /* Keep independent findings. */ }
      }
      if (nodeLiterals) {
        try { literal = checkLiterals(file) } catch { /* Preserve the parser diagnostics. */ }
      }
      return file
    }],
  } : undefined)
  const syntax = parsed?.status === 'no_syntax_errors' && literal
    ? { ...parsed, parser: 'v8-regexp' as const, status: 'syntax_error', diagnostics: [literal], totalDiagnostics: 1 }
    : parsed
  return { syntax, groups, literalsClean: literal === null && parsed?.status === 'no_syntax_errors' }
}

function finding(report: ReturnType<typeof inspect>, prior?: ReturnType<typeof inspect>) {
  const { syntax, groups } = report
  if (syntax?.status !== 'no_syntax_errors' || !groups || (prior && !prior.groups)) return
  const pair = addedBody(groups, prior?.groups)
  if (pair) return { path: syntax.path, hash: syntax.hash, ...pair }
}

export function reviewCodingSource(path: string, bytes: Buffer, hash: string) {
  const current = inspect(path, bytes, hash)
  return { syntax: current.syntax, duplicate: finding(current) }
}

// Load the immutable baseline only on a suspected error. The edit receipt
// and the proposal gate must agree on which pair was introduced.
export async function reviewCodingChange(
  path: string, bytes: Buffer, hash: string,
  before: { size: number; hash: string } | undefined,
  load: (hash: string) => Promise<Buffer | undefined>,
  nodeLiterals = false,
) {
  const current = inspect(path, bytes, hash, nodeLiterals)
  const syntaxError = current.syntax?.status === 'syntax_error'
  if (!before) return { syntax: current.syntax, duplicate: finding(current), newSyntaxError: syntaxError }
  const oldBytes = (current.groups?.size || syntaxError) && before.size <= 1024 * 1024 ? await load(before.hash) : undefined
  const previous = oldBytes ? inspect(path, oldBytes, before.hash, nodeLiterals) : undefined
  return {
    syntax: current.syntax,
    duplicate: previous ? finding(current, previous) : undefined,
    newSyntaxError: syntaxError && !!previous && (current.syntax?.parser === 'v8-regexp'
      ? previous.literalsClean
      : previous.syntax?.status !== 'syntax_error' || previous.syntax.parser === 'v8-regexp'),
  }
}

const syntaxOptions: ts.CompilerOptions = {
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  jsx: ts.JsxEmit.Preserve,
  experimentalDecorators: true,
}

// A parse failure can cascade to the end of the file. Probe only the
// very first location, once, on an in-memory copy. Never apply the edit.
function probeOmission(path: string, source: string, error: ts.Diagnostic | undefined) {
  if (!error || error.start === undefined || error.length !== 1) return
  const index = error.start
  const token = source[index]
  if (token !== ')' && token !== ']' && token !== '}') return
  try {
    const copy = source.slice(0, index) + source.slice(index + 1)
    const result = ts.transpileModule(copy, { fileName: path, reportDiagnostics: true, compilerOptions: syntaxOptions })
    if (result.diagnostics && !result.diagnostics.some((item) => item.category === ts.DiagnosticCategory.Error))
      return token
  } catch {
    // Keep the original diagnostic unchanged if the optional probe fails.
  }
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
      compilerOptions: syntaxOptions })
    const errors = (result.diagnostics ?? []).filter(item => item.category === ts.DiagnosticCategory.Error)
    // Never expose parser messages. Only numeric locations, codes and one
    // of three known delimiters can leave this helper.
    const omission = bytes.length <= 32 * 1024 ? probeOmission(path, source, errors[0]) : undefined
    const diagnostics = errors.slice(0, 8).map((item, index) => {
      const location = item.file?.getLineAndCharacterOfPosition(item.start ?? 0)
      return { code: item.code, line: (location?.line ?? 0) + 1, column: (location?.character ?? 0) + 1,
        ...(index === 0 && omission && { omission }) }
    })
    return { ...identity, status: errors.length ? 'syntax_error' : 'no_syntax_errors', diagnostics, totalDiagnostics: errors.length }
  } catch { return { ...identity, status: 'not_checked', reason: 'parser_unavailable' } }
}
