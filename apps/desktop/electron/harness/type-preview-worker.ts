import { parentPort, workerData } from 'node:worker_threads'
import ts from 'typescript'

export type TestImport = { source: string; specifier: string }
export type TypePreviewInput = {
  standard: string
  source: string
  baseline: string | undefined
  test: TestImport | undefined
  preserveShape: boolean
}

const { standard, source, baseline, test, preserveShape } = workerData as TypePreviewInput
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
  const suggestion = propose
    ? memberProposal(
        file,
        program.getTypeChecker(),
        relevant.filter((d) => d.code === 2339),
      )
    : undefined
  const records =
    preserveShape && !test && !issues.length ? recordReturns(file, program.getTypeChecker()) : undefined
  return { issues, relevant, suggestion, records }
}

// Look only at the actual value in equality assertions. An existing,
// unambiguous spelling in the developer's own test is the only source of
// replacement text. Do not infer property names from the implementation.
type Site = { line: number; column: number; code: number }
function assertedValue(node: ts.Node, checker: ts.TypeChecker, imports: Set<ts.Symbol>) {
  if (
    !ts.isCallExpression(node) ||
    !ts.isExpressionStatement(node.parent) ||
    !ts.isPropertyAccessExpression(node.expression) ||
    !ts.isIdentifier(node.expression.expression) ||
    !/^(?:equal|strictEqual|deepEqual|deepStrictEqual)$/u.test(node.expression.name.text)
  )
    return
  const binding = checker.getSymbolAtLocation(node.expression.expression)
  if (!binding || !imports.has(binding)) return
  const [actual, expected] = node.arguments
  // In particular, never turn a comparison into x.field === x.field.
  if (
    !expected ||
    !(
      ts.isStringLiteralLike(expected) ||
      ts.isNumericLiteral(expected) ||
      expected.kind === ts.SyntaxKind.TrueKeyword ||
      expected.kind === ts.SyntaxKind.FalseKeyword ||
      expected.kind === ts.SyntaxKind.NullKeyword
    )
  )
    return
  if (actual && ts.isPropertyAccessExpression(actual) && ts.isIdentifier(actual.name)) return actual
}

function memberProposal(file: ts.SourceFile, checker: ts.TypeChecker, issues: Site[]) {
  if (issues.length < 2 || issues.length > 8) return
  const imports = new Set<ts.Symbol>()
  for (const node of file.statements) {
    if (
      ts.isImportDeclaration(node) &&
      node.importClause?.name &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      /^node:assert(?:\/strict)?$/u.test(node.moduleSpecifier.text)
    ) {
      const binding = checker.getSymbolAtLocation(node.importClause.name)
      if (binding) imports.add(binding)
    }
  }
  if (!imports.size) return
  const locations = new Set(issues.map((d) => file.getPositionOfLineAndCharacter(d.line - 1, d.column - 1)))
  const sites: ts.PropertyAccessExpression[] = []
  const examples: ts.PropertyAccessExpression[] = []
  function visit(node: ts.Node) {
    const actual = assertedValue(node, checker, imports)
    if (actual) {
      if (ts.isIdentifier(actual.expression) && locations.has(actual.name.getStart(file))) sites.push(actual)
      else if (ts.isPropertyAccessExpression(actual.expression)) examples.push(actual)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  const first = sites[0]
  if (!first || sites.length !== issues.length) return
  const before = first.name.getText(file)
  const typeOf = (value: ts.Node) => checker.getNonNullableType(checker.getTypeAtLocation(value))
  const receiver = typeOf(first.expression)
  if (sites.some((site) => site.name.getText(file) !== before || typeOf(site.expression) !== receiver)) return
  // A different object, or two plausible parent fields (tax.amount and
  // total.amount), cannot establish what the author meant to assert.
  const properties = checker.getPropertiesOfType(receiver)
  if (properties.length > 32) return
  const containers = properties.filter((field) => {
    const type = checker.getTypeOfSymbolAtLocation(field, first.expression)
    return checker.getPropertyOfType(checker.getNonNullableType(type), before)
  })
  if (containers.length !== 1) return
  const after = containers[0]!.getName() + '.' + before
  let offset: number | undefined
  for (const example of examples) {
    if (example.name.getText(file) !== before) continue
    const access = example.expression
    if (
      !ts.isPropertyAccessExpression(access) ||
      !ts.isIdentifier(access.expression) ||
      typeOf(access.expression) !== receiver
    )
      return
    offset = access.name.getStart(file)
    if (file.text.slice(offset, example.name.end) !== after) return
  }
  if (offset === undefined) return
  let fixed = file.text
  for (const site of sites.reverse()) {
    const pos = site.name.getStart(file)
    fixed = fixed.slice(0, pos) + after + fixed.slice(pos + before.length)
  }
  return { memberSpan: { start: offset, length: after.length }, fixed }
}

// A call site is questionable only when it disagrees with BOTH versions
// and the diagnostic disappears when the single local import is unresolved.
// Do not suggest reverting a new API just because the old one differs.
function atCallSite() {
  if (!test || baseline === undefined) return []
  const current = inspect(source, test.source, true)
  if (!current || !current.relevant.length || current.relevant.length > 8) return []
  const { relevant, suggestion } = current
  const prior = inspect(baseline, test.source, !!suggestion)
  const original = prior?.issues
  const unrelated = inspect(undefined)?.issues
  if (!original || !unrelated) return []
  const shared = relevant.filter(({ code, line, column }) => {
    const same = (issue: (typeof relevant)[number]) =>
      issue.code === code && issue.line === line && issue.column === column
    return original.some(same) && !unrelated.some(same)
  })
  if (
    !suggestion ||
    !prior?.suggestion ||
    shared.length !== relevant.length ||
    suggestion.memberSpan.start !== prior.suggestion.memberSpan.start ||
    suggestion.fixed !== prior.suggestion.fixed
  )
    return shared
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

export type ShapeChange = { line: number; column: number; added: number; removed: number }
type RecordReturn = { line: number; column: number; fields: Set<string> }

// Inspect each return separately. An inferred union for the whole method can
// hide a change in just one branch. Keep field names inside this worker.
function recordReturns(file: ts.SourceFile, checker: ts.TypeChecker) {
  const records = new Map<string, RecordReturn[]>()
  let remaining = 128
  function add(
    name: ts.Identifier,
    fn: ts.FunctionDeclaration | ts.MethodDeclaration | ts.ArrowFunction | ts.FunctionExpression,
    owner = '',
  ) {
    if (
      !fn.body ||
      fn.typeParameters ||
      fn.asteriskToken ||
      ts.getCombinedModifierFlags(fn) &
        (ts.ModifierFlags.Async | ts.ModifierFlags.Private | ts.ModifierFlags.Protected) ||
      checker.getSymbolAtLocation(name)?.declarations?.length !== 1
    )
      return
    const points: RecordReturn[] = []
    let uncertain = false
    function visit(node: ts.Node): void {
      if (uncertain || ts.isFunctionLike(node) || ts.isClassLike(node)) return
      if (!ts.isReturnStatement(node)) return ts.forEachChild(node, visit)
      if (node.expression) capture(node.expression)
    }
    function capture(value: ts.Expression) {
      if (--remaining < 0) {
        uncertain = true
        return
      }
      const type = checker.getNonNullableType(checker.getTypeAtLocation(value))
      if (type.flags & ts.TypeFlags.Never) return
      const fields = type.getProperties()
      if (
        !(type.flags & ts.TypeFlags.Object) ||
        type.isClass() ||
        type.getCallSignatures().length ||
        type.getConstructSignatures().length ||
        checker.getIndexInfosOfType(type).length ||
        !fields.length ||
        fields.length > 32 ||
        fields.some(
          (field) =>
            !(field.flags & ts.SymbolFlags.Property) ||
            !!(field.flags & ts.SymbolFlags.Optional) ||
            field.getName().startsWith('__@'),
        )
      ) {
        uncertain = true
        return
      }
      const { line, character } = file.getLineAndCharacterOfPosition(value.getStart(file))
      points.push({ line: line + 1, column: character + 1, fields: new Set(fields.map((f) => f.getName())) })
    }
    if (ts.isBlock(fn.body)) visit(fn.body)
    else capture(fn.body)
    if (!uncertain && points.length) records.set(owner + name.text, points)
  }
  for (const part of file.statements) {
    if (remaining < 0) break
    if (!ts.canHaveModifiers(part) || !ts.getModifiers(part)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
      continue
    if (ts.isFunctionDeclaration(part) && part.name) add(part.name, part)
    if (ts.isVariableStatement(part) && part.declarationList.flags & ts.NodeFlags.Const) {
      for (const { name, initializer } of part.declarationList.declarations) {
        if (
          ts.isIdentifier(name) &&
          initializer &&
          (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))
        )
          add(name, initializer)
      }
    }
    if (ts.isClassDeclaration(part) && part.name) {
      for (const method of part.members) {
        if (!ts.isMethodDeclaration(method) || !ts.isIdentifier(method.name)) continue
        const separator = ts.getCombinedModifierFlags(method) & ts.ModifierFlags.Static ? '.' : '#'
        add(method.name, method, part.name.text + separator)
      }
    }
  }
  return records
}

function changedReturn(
  before: Map<string, RecordReturn[]>,
  after: Map<string, RecordReturn[]>,
): ShapeChange | undefined {
  for (const [key, points] of after) {
    const prior = before.get(key)
    const fields = prior?.[0]?.fields
    if (
      !prior ||
      !fields ||
      !prior.every((p) => p.fields.size === fields.size && [...p.fields].every((f) => fields.has(f)))
    )
      continue
    for (const point of points) {
      const added = [...point.fields].filter((f) => !fields.has(f)).length
      const removed = [...fields].filter((f) => !point.fields.has(f)).length
      if (added || removed) return { line: point.line, column: point.column, added, removed }
    }
  }
}

function inModule() {
  const current = inspect(source)
  // An unavailable baseline or existing errors make attribution uncertain.
  if (!current || current.issues.length > 8) return []
  if (current.issues.length)
    return baseline === undefined || inspect(baseline)?.issues.length === 0 ? current.issues : []
  if (!current.records?.size || baseline === undefined) return []
  const prior = inspect(baseline)?.records
  return prior ? (changedReturn(prior, current.records) ?? []) : []
}
parentPort!.postMessage(test ? atCallSite() : inModule())
