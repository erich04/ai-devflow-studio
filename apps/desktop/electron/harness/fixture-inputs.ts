import path from 'node:path'
import ts from 'typescript'
import { redactSensitiveText } from '@ai-devflow/shared'
import { privateCodingPath } from '../coding-repository-focus'
import type { CodingFileEntry } from '../coding-candidate-workspace'
import { InvalidFixtureDraft } from '../native-coding-fixture-cases'

type Source = { path: string; source: string }
export type FixtureInputContract = {
  property: string
  required: string[]
  keys: string[]
  shared: string[]
  nested?: InputRecord[]
}
const parse = (file: Source) => ts.createSourceFile(file.path, file.source, ts.ScriptTarget.Latest, true)
function safeName(name: ts.PropertyName | undefined) {
  if (!name || !ts.isIdentifier(name) || !/^[a-zA-Z_]\w{0,63}$/u.test(name.text)) return
  return redactSensitiveText(name.text).value === name.text ? name.text : undefined
}
function arrayEntry(type: ts.TypeNode | undefined) {
  if (!type) return
  if (ts.isTypeOperatorNode(type) && type.operator === ts.SyntaxKind.ReadonlyKeyword) type = type.type
  if (ts.isArrayTypeNode(type)) return type.elementType
  if (
    ts.isTypeReferenceNode(type) &&
    ts.isIdentifier(type.typeName) &&
    ['Array', 'ReadonlyArray'].includes(type.typeName.text)
  )
    return type.typeArguments?.[0]
}
function readFields(fields: ts.NodeArray<ts.TypeElement>) {
  const keys: string[] = [],
    required: string[] = []
  for (const field of fields) {
    const key = safeName(field.name)
    if (!key || !ts.isPropertySignature(field) || keys.includes(key)) return
    keys.push(key)
    if (!field.questionToken) required.push(key)
  }
  if (required.length && keys.length >= 3 && keys.length <= 40)
    return { keys: keys.sort(), required: required.sort() }
}
type InputRecord = { path: string; required: string[]; optional: string[] }
function publicField(key: string) {
  return !/(?:token|password|secret|cookie|credential|privatekey|apikey|authorization)/iu.test(
    key.replaceAll('_', ''),
  )
}
function fieldNames(required: string[], shared: string[]) {
  return {
    required: required.filter(publicField),
    optional: shared.filter((k) => publicField(k) && !required.includes(k)),
  }
}
// A collection element may carry a child record which in turn owns another
// collection. Follow only literal or locally declared types. No paths, comments,
// initializer data or inferred runtime values are part of these hints.
function nestedRecords(root: ts.NodeArray<ts.TypeElement>, types: Map<string, ts.NodeArray<ts.TypeElement>>) {
  const rows: InputRecord[] = []
  const visit = (fields: ts.NodeArray<ts.TypeElement>, prefix: string, depth: number) => {
    for (const field of fields) {
      if (rows.length >= 40) break
      const key = safeName(field.name)
      if (!key || !publicField(key) || !ts.isPropertySignature(field) || !field.type) continue
      const entry = arrayEntry(field.type),
        type = entry ?? field.type
      const children = ts.isTypeLiteralNode(type)
        ? type.members
        : ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)
          ? types.get(type.typeName.text)
          : undefined
      if (!children || children === root) continue
      const shape = readFields(children)
      if (!shape) continue
      const path = prefix + key + (entry ? '[]' : '')
      rows.push({ path, ...fieldNames(shape.required, shape.keys) })
      if (depth < 2 && !entry) visit(children, path + '.', depth + 1)
    }
  }
  visit(root, '', 1)
  return rows
}

// Only the independent author sees a possible correspondence. Suffix matches
// never authorize substitutions, reject a case, or change the baseline.
export function inputShapeAdvice(contracts: FixtureInputContract[], approved: string) {
  const records: Array<{
    requested: string
    baseline: string
    relation: 'exact' | 'similar'
    required: string[]
    optional: string[]
    nested: InputRecord[]
  }> = []
  const note = {
    guidance:
      'Field names observed in public baseline types. Check the actual caller. Similar collection names are hints only. The outer operation and each nested item can use different identifiers and timestamps. Build representative inputs, preserving intentional edge cases. These records do not define the requested change.',
    records,
  }
  const terms = new Set(approved.match(/[A-Za-z_][A-Za-z0-9_]*/gu))
  const possible = new Map<string, FixtureInputContract[]>()
  for (const c of contracts) {
    if (!publicField(c.property)) continue
    for (const part of c.property.matchAll(/[A-Z][a-z]{3,}s$/gu)) {
      const name = part[0]!.toLowerCase()
      if (terms.has(name)) possible.set(name, [...(possible.get(name) ?? []), c])
    }
  }
  const exact = contracts.filter((c) => publicField(c.property) && terms.has(c.property))
  const included = new Map<string, FixtureInputContract>()
  function add(c: FixtureInputContract, requested: string) {
    if (included.has(c.property) || records.length >= 3) return
    const row = {
      requested,
      baseline: c.property,
      relation: requested === c.property ? ('exact' as const) : ('similar' as const),
      ...fieldNames(c.required, c.shared),
      nested: [] as InputRecord[],
    }
    if (!row.required.length) return
    records.push(row)
    if (JSON.stringify(note).length > 2000) {
      records.pop()
      return
    }
    included.set(c.property, c)
  }
  for (const c of exact) add(c, c.property)
  for (const [name, group] of possible)
    if (group.length === 1 && !exact.some((c) => c.property === name)) add(group[0]!, name)
  // Fit the outer records first. Keep children with their parents. Favor
  // names from the task, then nested records that clarify multiple levels.
  for (const row of records) {
    const groups = new Map<string, InputRecord[]>()
    for (const child of included.get(row.baseline)?.nested ?? []) {
      const parent = child.path.split('.')[0]!
      const group = groups.get(parent) ?? []
      group.push(child)
      groups.set(parent, group)
    }
    const rank = (group: InputRecord[]) =>
      Number(group.length > 1) +
      2 * Number(group.some((item) => item.path.split('.').some((name) => terms.has(name.replace(/\[\]$/u, '')))))
    for (const group of [...groups.values()].sort((a, b) => rank(b) - rank(a))) {
      for (const item of group) {
        if (row.nested.length === 8) break
        row.nested.push(item)
        if (JSON.stringify(note).length > 2000) {
          row.nested.pop()
          if (item === group[0]) break
        }
      }
    }
  }
  return records.length ? note : undefined
}

// Direct public imports from immutable B only. Do not load a TypeScript project,
// resolve packages, execute plugins or follow arbitrary host paths.
export async function fixtureInputContracts(
  products: Source[],
  manifest: readonly Pick<CodingFileEntry, 'hash' | 'path' | 'size'>[],
  blob: (hash: string) => Promise<Buffer>,
) {
  const available = new Map(manifest.map((f) => [f.path, f]))
  const trees = new Map(products.filter((f) => !privateCodingPath.test(f.path)).map((f) => [f.path, parse(f)]))
  let bytes = 1536 * 1024
  for (const tree of [...trees.values()])
    for (const node of tree.statements) {
      if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) continue
      const name = node.moduleSpecifier.text
      if (!/^\.{1,2}\/[\w./-]+$/u.test(name)) continue
      const key = path.posix.join(path.posix.dirname(tree.fileName), name.replace(/\.js$/u, '')) + '.ts'
      if (!key || key.startsWith('../') || privateCodingPath.test(key) || trees.has(key) || trees.size >= 40)
        continue
      const entry = available.get(key)
      if (!entry || entry.size > 512 * 1024 || entry.size > bytes) continue
      bytes -= entry.size
      const data = await blob(entry.hash)
      if (!data.includes(0)) trees.set(key, parse({ path: key, source: data.toString('utf8') }))
    }
  const found = new Map<string, FixtureInputContract | null>()
  for (const tree of trees.values()) {
    const types = new Map<string, ts.NodeArray<ts.TypeElement>>()
    for (const declaration of tree.statements) {
      if (ts.isInterfaceDeclaration(declaration) && !declaration.heritageClauses)
        types.set(declaration.name.text, declaration.members)
      if (ts.isTypeAliasDeclaration(declaration) && ts.isTypeLiteralNode(declaration.type))
        types.set(declaration.name.text, declaration.type.members)
    }
    for (const declaration of tree.statements) {
      if (
        !(ts.isInterfaceDeclaration(declaration) || ts.isTypeAliasDeclaration(declaration)) ||
        !declaration.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      )
        continue
      for (const field of types.get(declaration.name.text) ?? []) {
        if (!ts.isPropertySignature(field)) continue
        const property = safeName(field.name),
          item = arrayEntry(field.type)
        if (!property || !item) continue
        const fields = ts.isTypeLiteralNode(item)
          ? item.members
          : ts.isTypeReferenceNode(item) && ts.isIdentifier(item.typeName)
            ? types.get(item.typeName.text)
            : undefined
        const shape = fields && readFields(fields)
        const existing = found.get(property)
        if (!shape || existing === null) {
          found.set(property, null)
        } else if (!existing) {
          found.set(property, { property, ...shape, shared: shape.keys, nested: nestedRecords(fields!, types) })
        } else {
          // Summaries and full records can expose different projections. Only
          // reject a missing field required by every shape, corroborated by
          // other shared fields. An alias allowed by any shape remains valid.
          const shared = existing.shared.filter((key) => shape.keys.includes(key))
          const required = existing.required.filter((key) => shape.required.includes(key))
          const keys = [...new Set([...existing.keys, ...shape.keys])].sort()
          found.set(
            property,
            required.length && shared.length >= 3 && keys.length <= 128
              ? { property, required, keys, shared }
              : null,
          )
        }
      }
    }
  }
  return [...found.values()].filter((v): v is FixtureInputContract => !!v).slice(0, 128)
}

function isObservation(node: ts.Node) {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (ts.isCallExpression(n) && /^(?:expect|assert|check|vi)\b/u.test(n.expression.getText().trim())) return true
  }
  return false
}
function mismatch(contract: FixtureInputContract, record: ts.ObjectLiteralExpression, approved: string) {
  const keys = new Set<string>()
  for (const field of record.properties) {
    const key = safeName(field.name)
    if (!key || !(ts.isPropertyAssignment(field) || ts.isShorthandPropertyAssignment(field)) || keys.has(key))
      return
    keys.add(key)
  }
  if (contract.shared.filter((k) => keys.has(k)).length < 2) return
  for (const field of record.properties) {
    if (!ts.isPropertyAssignment(field) || !ts.isPropertyAccessExpression(field.initializer)) continue
    const real = safeName(field.initializer.name),
      alias = safeName(field.name)
    if (
      !alias ||
      !real ||
      !contract.required.includes(real) ||
      keys.has(real) ||
      contract.keys.includes(alias) ||
      !alias.toLowerCase().endsWith(real.toLowerCase()) ||
      approved.includes(alias)
    )
      continue
    return { property: contract.property, real, alias }
  }
}

function conflicts(contracts: FixtureInputContract[], source: string, approved: string) {
  const tree = parse({ path: 'draft.tsx', source })
  const context = new Map(contracts.map((c) => [c.property, c]))
  const values = new Map<string, ts.ObjectLiteralExpression | null>()
  const results = new Map<string, ReturnType<typeof mismatch>>()
  function collect(n: ts.Node) {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
      const k = n.name.text
      const stable = ts.isVariableDeclarationList(n.parent) && (n.parent.flags & ts.NodeFlags.Const) !== 0
      values.set(
        k,
        !values.has(k) && stable && n.initializer && ts.isObjectLiteralExpression(n.initializer)
          ? n.initializer
          : null,
      )
    }
    ts.forEachChild(n, collect)
  }
  function visit(n: ts.Node) {
    if (ts.isPropertyAssignment(n) && ts.isArrayLiteralExpression(n.initializer)) {
      const contract = context.get(safeName(n.name) ?? '')
      if (contract && !isObservation(n))
        for (const entry of n.initializer.elements) {
          const record = ts.isIdentifier(entry)
            ? values.get(entry.text)
            : ts.isObjectLiteralExpression(entry)
              ? entry
              : null
          if (!record) continue
          const issue = mismatch(contract, record, approved)
          if (issue) results.set(JSON.stringify(issue), issue)
        }
    }
    ts.forEachChild(n, visit)
  }
  collect(tree)
  visit(tree)
  return results
}

// Reject only a *new* contradictory setup. The author gets field names, never
// data values. Negative tests and explicit schema changes need their original inputs.
export function checkFixtureInputs(
  contracts: FixtureInputContract[] | undefined,
  control: string,
  body: string,
  approved: string,
) {
  if (
    !contracts?.length ||
    body.length > 128000 ||
    control.length > 128000 ||
    /缺少|缺失|无效|非法|畸形|错误输入|不完整|不合法|缺字段|\b(?:missing|malformed|invalid|incomplete|corrupt|omit(?:ted)?)\b/iu.test(
      approved,
    )
  )
    return
  const proposed = conflicts(contracts, body, approved)
  if (!proposed.size) return
  const old = conflicts(contracts, control, approved)
  for (const [key, issue] of proposed)
    if (issue && !old.has(key)) throw new InvalidFixtureDraft(inputExplanation(issue))
}
function inputExplanation(issue: NonNullable<ReturnType<typeof mismatch>>) {
  return `Check the input to ${issue.property}. Its baseline record requires ${issue.real} but the variation introduces ${issue.alias}. Construct a valid input from the original type or factory before testing the requested behavior.`
}

// One diagnostic from a previously rejected setup, confirmed independently
// against B. Never obtain edits or names by interpreting arbitrary feedback.
export function uniqueFieldIssue(
  contracts: FixtureInputContract[],
  inserts: string[],
  scenario: string,
  feedback: string,
) {
  const text = inserts.join('\n')
  if (!contracts.length || text.length > 32000) return
  const found = conflicts(contracts, text, '')
  if (found.size !== 1) return
  const issue = [...found.values()][0]
  if (!issue || !feedback.includes(scenario + ': ' + inputExplanation(issue))) return
  if (['constructor', 'prototype', '__proto__'].includes(issue.real)) return
  if (!text.includes(issue.alias + ':') || text.indexOf(issue.alias) !== text.lastIndexOf(issue.alias)) return
  return issue
}
