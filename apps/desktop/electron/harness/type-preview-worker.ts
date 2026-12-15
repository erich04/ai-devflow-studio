import { parentPort, workerData } from 'node:worker_threads'
import ts from 'typescript'

const { standard, source, baseline } = workerData as { standard: string; source: string; baseline?: string }
const options: ts.CompilerOptions = {
  noLib: true,
  noResolve: true,
  types: [],
  noEmit: true,
  skipLibCheck: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  strict: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
}

// Two virtual files. Compiler callbacks have no filesystem, config, module
// loader or external type resolution. The edited module never executes.
function inspect(code: string) {
  const filename = '/module.ts'
  const files = new Map([
    ['/standard.d.ts', standard],
    [filename, code],
  ])
  const host: ts.CompilerHost = {
    getSourceFile(name, languageVersion) {
      const text = files.get(name)
      if (text !== undefined) return ts.createSourceFile(name, text, languageVersion)
    },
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

// Keep every diagnostic from small reports so the host can discard unknown cases.
const current = inspect(source)
// An unavailable baseline or existing errors make attribution uncertain.
parentPort!.postMessage(
  current?.length && current.length <= 8 && (baseline === undefined || inspect(baseline)?.length === 0)
    ? current
    : [],
)
