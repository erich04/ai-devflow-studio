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
function inspect(code: string | undefined, caller = test?.source, propose = false) {
  const dependency = '/module.ts'
  const filename = test ? '/caller.mjs' : dependency
  const files = new Map([['/standard.d.ts', standard]])
  if (code !== undefined) files.set(dependency, code)
  if (caller !== undefined) files.set(filename, caller)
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
  const issues = program.getSemanticDiagnostics(file).map((item) => {
    const { line, character } = file.getLineAndCharacterOfPosition(item.start ?? 0)
    return { code: item.code, line: line + 1, column: character + 1 }
  })
  const relevant = issues.filter((d) => d.code === 2339 || d.code === 2554)
  const suggestion = propose ? memberProposal(file, program.getTypeChecker(), relevant) : undefined
  return { issues, relevant, suggestion }
}

// Look only at the actual value in equality assertions. An existing,
// unambiguous spelling in the developer's own test is the only source of
// replacement text. Do not infer property names from the implementation.
type Site = { line: number; column: number; code: number }
function memberProposal(file: ts.SourceFile, checker: ts.TypeChecker, issues: Site[]) {
  if (issues.length < 2 || issues.length > 8 || issues.some((d) => d.code !== 2339)) return
  const source = file.text
  const controls = new Set<ts.Symbol>()
  for (const node of file.statements) {
    if (
      ts.isImportDeclaration(node) &&
      node.importClause?.name &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      /^node:assert(?:\/strict)?$/u.test(node.moduleSpecifier.text)
    ) {
      const binding = checker.getSymbolAtLocation(node.importClause.name)
      if (binding) controls.add(binding)
    }
  }
  if (!controls.size) return
  const locations = new Set(issues.map((d) => file.getPositionOfLineAndCharacter(d.line - 1, d.column - 1)))
  const seen: number[] = []
  const examples = new Map<string, Map<string, number>>()
  const names = new Set<string>()
  function visit(node: ts.Node) {
    if (
      ts.isCallExpression(node) &&
      ts.isExpressionStatement(node.parent) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      controls.has(checker.getSymbolAtLocation(node.expression.expression)!) &&
      /^(?:equal|strictEqual|deepEqual|deepStrictEqual)$/u.test(node.expression.name.text)
    ) {
      const value = node.arguments[0]
      if (value && ts.isPropertyAccessExpression(value) && ts.isIdentifier(value.name)) {
        const start = value.name.getStart(file)
        const name = value.name.getText(file)
        if (ts.isIdentifier(value.expression) && locations.has(start)) {
          seen.push(start)
          names.add(name)
        } else if (
          ts.isPropertyAccessExpression(value.expression) &&
          ts.isIdentifier(value.expression.expression)
        ) {
          const forms = examples.get(name) ?? new Map<string, number>()
          const offset = value.expression.name.getStart(file)
          forms.set(source.slice(offset, value.name.end), offset)
          examples.set(name, forms)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  const [before] = names
  if (
    seen.length !== issues.length ||
    names.size !== 1 ||
    !before ||
    !/^[A-Za-z_][A-Za-z0-9_]{0,31}$/u.test(before)
  )
    return
  const forms = examples.get(before)
  if (forms?.size !== 1) return
  const [after] = forms.keys()
  if (!after || !/^[A-Za-z_][A-Za-z0-9_]{0,31}\.[A-Za-z_][A-Za-z0-9_]{0,31}$/u.test(after)) return
  let fixed = source
  for (const pos of seen.reverse()) fixed = fixed.slice(0, pos) + after + fixed.slice(pos + before.length)
  return { memberSpan: { start: forms.get(after)!, length: after.length }, fixed }
}

// A call site is questionable only when it disagrees with BOTH versions
// and the diagnostic disappears when the single local import is unresolved.
// Do not suggest reverting a new API just because the old one differs.
function atCallSite() {
  if (!test || baseline === undefined) return []
  const current = inspect(source, test.source, true)
  if (!current || !current.relevant.length || current.relevant.length > 8) return []
  const { relevant, suggestion } = current
  const original = inspect(baseline)?.issues
  const unrelated = inspect(undefined)?.issues
  if (!original || !unrelated) return []
  const shared = relevant.filter(({ code, line, column }) => {
    const same = (issue: (typeof relevant)[number]) =>
      issue.code === code && issue.line === line && issue.column === column
    return original.some(same) && !unrelated.some(same)
  })
  if (!suggestion || shared.length !== relevant.length) return shared
  // A test for a new option can have an argument-count diagnostic on
  // the old API only. Preserve it at exactly the same location, along
  // with the missing Node declaration files. No new errors may appear.
  const { memberSpan, fixed } = suggestion
  const matches = (code: string, prior: Site[], old: boolean) => {
    const keep = prior.filter((d) => d.code === 2307 || (old && d.code === 2554))
    if (keep.length + shared.length !== prior.length) return false
    const after = inspect(code, fixed)?.issues
    return (
      after?.length === keep.length &&
      after.every((item, i) => {
        const expected = keep[i]!
        return item.code === expected.code && item.line === expected.line && item.column === expected.column
      })
    )
  }
  if (!matches(source, current.issues, false) || !matches(baseline, original, true)) return shared
  return shared.map((item, i) => (i === 0 ? { ...item, memberSpan } : item))
}

function inModule() {
  const current = inspect(source)?.issues
  // An unavailable baseline or existing errors make attribution uncertain.
  return current?.length &&
    current.length <= 8 &&
    (baseline === undefined || inspect(baseline)?.issues.length === 0)
    ? current
    : []
}
parentPort!.postMessage(test ? atCallSite() : inModule())
