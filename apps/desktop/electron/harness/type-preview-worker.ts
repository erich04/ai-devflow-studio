import { parentPort, workerData } from 'node:worker_threads'
import ts from 'typescript'

export type TestImport = { source: string; specifier: string }
export type TypePreviewInput = {
  standard: string
  source: string
  baseline: string | undefined
  test: TestImport | undefined
}

const { standard, source, baseline, test } = workerData as TypePreviewInput
const options: ts.CompilerOptions = {
  noLib: true,
  noResolve: true,
  types: [],
  noEmit: true,
  ...(test && { allowJs: true, checkJs: true, allowImportingTsExtensions: true }),
  skipLibCheck: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  strict: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
}

// Compiler callbacks see only virtual files. No filesystem access,
// project config, module execution or external type resolution.
function inspect(code: string | undefined) {
  const dependency = '/module.ts'
  const filename = test ? '/caller.mjs' : dependency
  const files = new Map([['/standard.d.ts', standard]])
  if (code !== undefined) files.set(dependency, code)
  if (test) files.set(filename, test.source)
  const host: ts.CompilerHost = {
    getSourceFile(name, languageVersion) {
      const text = files.get(name)
      if (text !== undefined) return ts.createSourceFile(name, text, languageVersion)
    },
    resolveModuleNames: (names) =>
      names.map((name) =>
        test && name === test.specifier && code !== undefined
          ? { resolvedFileName: dependency, extension: ts.Extension.Ts }
          : undefined,
      ),
    getDefaultLibFileName: () => '/standard.d.ts',
    writeFile: () => {},
    getCurrentDirectory: () => '/',
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (name) => files.has(name),
    readFile: (name) => files.get(name),
  }
  const program = ts.createProgram([...files.keys()], options, host)
  if (test && code !== undefined) {
    const imported = program.getSourceFile(dependency)
    if (!imported || !ts.isExternalModule(imported) || program.getSyntacticDiagnostics(imported).length) return
  }
  const file = program.getSourceFile(filename)
  if (
    !file ||
    !ts.isExternalModule(file) ||
    program.getSyntacticDiagnostics(file).length ||
    program.getGlobalDiagnostics().length
  )
    return
  return program.getSemanticDiagnostics(file).map((item) => {
    const { line, character } = file.getLineAndCharacterOfPosition(item.start ?? 0)
    return { code: item.code, line: line + 1, column: character + 1 }
  })
}

// A call site is questionable only when it disagrees with BOTH versions
// and the diagnostic disappears when the single local import is unresolved.
// Do not suggest reverting a new API just because the old one differs.
function atCallSite() {
  if (!test || baseline === undefined) return []
  const relevant = inspect(source)?.filter((d) => d.code === 2339 || d.code === 2554)
  if (!relevant?.length || relevant.length > 8) return []
  const original = inspect(baseline)
  const unrelated = inspect(undefined)
  if (!original || !unrelated) return []
  return relevant.filter(({ code, line, column }) => {
    const same = (issue: (typeof relevant)[number]) =>
      issue.code === code && issue.line === line && issue.column === column
    return original.some(same) && !unrelated.some(same)
  })
}

function inModule() {
  const current = inspect(source)
  // An unavailable baseline or existing errors make attribution uncertain.
  return current?.length && current.length <= 8 && (baseline === undefined || inspect(baseline)?.length === 0)
    ? current
    : []
}
parentPort!.postMessage(test ? atCallSite() : inModule())
