import ts from 'typescript'
import { redactSecrets } from '@ai-devflow/shared'
import type { CodingFileEntry } from '../coding-candidate-workspace'
import { isCodingTestInput } from '../coding-test-inputs'
import { resolveFile } from './impact'
import { testSelection } from './extra-tests'

export type Baseline = { files: readonly CodingFileEntry[]; blob(hash: string): Promise<Buffer> }
type Location = { test: string; importLine: number; path: string; symbol: string; line: number }
type Import = Omit<Location, 'line'>
const line = (tree: ts.SourceFile, node: ts.Node) =>
  tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1

export function exportsOf(tree: ts.SourceFile) {
  const locations = new Map<string, number>()
  for (const statement of tree.statements) {
    if (
      !ts.canHaveModifiers(statement) ||
      !ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    )
      continue
    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) locations.set(decl.name.text, line(tree, decl))
      }
    } else if (
      ((ts.isFunctionDeclaration(statement) && statement.body) || ts.isClassDeclaration(statement)) &&
      statement.name
    ) {
      locations.set(statement.name.text, line(tree, statement.name))
    }
  }
  return locations
}

function importedSource(files: ReadonlyMap<string, unknown>, test: string, statement: ts.Statement) {
  if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) return
  const clause = statement.importClause
  if (!clause || clause.isTypeOnly) return
  const { namedBindings: names } = clause
  if (!clause.name && (!names || (ts.isNamedImports(names) && !names.elements.some((item) => !item.isTypeOnly))))
    return
  const path = resolveFile(files, test, statement.moduleSpecifier.text)
  if (path && !isCodingTestInput(path) && !path.endsWith('.d.ts')) return { path, names }
}

// Private Node bodies run in an async function at the repository root.
// Suggest a starting statement only from evidence already selected for this
// request. Do not read more files, rewrite the author's program or assert a result.
export function rootImportExample(
  command: string,
  files: readonly { path: string; content: string; truncated?: boolean }[],
) {
  const selected = testSelection(command)
  if (selected?.runner !== 'node') return
  const visible = new Map(files.map((file) => [file.path, file]))
  for (const test of selected.files.slice(0, 4)) {
    const file = visible.get(test)
    if (!file || file.truncated) continue
    const tree = ts.createSourceFile(test, file.content, ts.ScriptTarget.Latest, false)
    for (const stmt of tree.statements) {
      const path = importedSource(visible, test, stmt)?.path
      if (
        !path ||
        path.length > 220 ||
        !/^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.[cm]?[jt]s$/u.test(path) ||
        redactSecrets(path).redacted
      )
        continue
      return "const api = await import('./" + path + "');"
    }
  }
}

/** Derive starting coordinates only from literal public tests in the authorized
 * base. No source snippets, guessed paths, type-only edges or implied reads.
 * These coordinates are hints, not evidence for an edit or for verification. */
export async function publicEntryPoints(
  base: Baseline,
  readable: (file: string) => void,
  command: string,
  objective: string,
  signal: AbortSignal,
) {
  const selected = testSelection(command)
  if (!selected) return
  const visible = new Map<string, CodingFileEntry>()
  for (const file of base.files) {
    if (
      file.path.length > 220 ||
      file.size > 384 * 1024 ||
      !/^([\w.-]+\/)*[\w.-]+\.[cm]?[jt]sx?$/u.test(file.path)
    )
      continue
    if (redactSecrets(file.path).redacted) continue
    try {
      readable(file.path)
    } catch {
      continue
    }
    visible.set(file.path, file)
  }
  let remaining = 1024 * 1024
  async function source(path: string) {
    signal.throwIfAborted()
    const meta = visible.get(path)
    if (!meta || meta.size > remaining) return
    remaining -= meta.size
    const content = await base.blob(meta.hash)
    signal.throwIfAborted()
    if (!content.includes(0))
      return ts.createSourceFile(path, content.toString('utf8'), ts.ScriptTarget.Latest, false)
  }
  const imports: Import[] = []
  for (const test of selected.files.slice(0, 4)) {
    const tree = await source(test)
    if (!tree) continue
    for (const statement of tree.statements) {
      const target = importedSource(visible, test, statement)
      if (!target?.names || !ts.isNamedImports(target.names)) continue
      const { path, names } = target
      for (const item of names.elements) {
        const name = item.propertyName ?? item.name
        if (
          item.isTypeOnly ||
          !ts.isIdentifier(name) ||
          name.text.length > 100 ||
          redactSecrets(name.text).redacted
        )
          continue
        imports.push({ test, importLine: line(tree, item), path, symbol: name.text })
        if (imports.length >= 128) break
      }
      if (imports.length >= 128) break
    }
    if (imports.length >= 128) break
  }
  const identifiers = new Set(objective.match(/[A-Za-z_$][\w$]*/gu))
  imports.sort((a, b) => Number(identifiers.has(b.symbol)) - Number(identifiers.has(a.symbol)))
  const tables = new Map<string, Map<string, number>>(),
    links: Location[] = []
  for (const edge of imports) {
    if (!tables.has(edge.path)) {
      if (tables.size >= 8) continue
      const tree = await source(edge.path)
      tables.set(edge.path, tree ? exportsOf(tree) : new Map())
    }
    const at = tables.get(edge.path)?.get(edge.symbol)
    if (at && !links.some((item) => item.path === edge.path && item.symbol === edge.symbol))
      links.push({ ...edge, line: at })
    if (links.length >= 5) break
  }
  if (!links.length) return
  return {
    links,
    scope:
      'Named imports from saved public tests on the original baseline, not coverage. Read the current implementation and caller before editing.',
  }
}
