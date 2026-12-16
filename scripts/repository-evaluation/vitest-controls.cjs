// Offline static comparison over the #346 public tests. No historical code is run.
// Start in the checkout being measured with Node 24, tsx and full project history.
// node --import tsx "/path/to/Native-vitest-controls.cjs"
'use strict'
const cp = require('node:child_process')
const path = require('node:path')
const ts = require(path.join(process.cwd(), 'node_modules/typescript'))
const base = '678580203cabcf7cafc90fe80de80ded165914a6'
const git = (args, opt = {}) =>
  cp.execFileSync('git', args, { encoding: 'utf8', maxBuffer: 100 * 1024 * 1024, ...opt })
const names = git(['ls-tree', '-r', '--name-only', base]).split('\n').filter(Boolean)
const tests = names.filter((s) => /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(s))
function getTexts(names) {
  const b = git(['cat-file', '--batch'], {
    encoding: null,
    input: names.map((t) => base + ':' + t + '\n').join(''),
  })
  const map = new Map()
  let at = 0
  for (const name of names) {
    const e = b.indexOf(10, at)
    const [hash, kind, len] = b.subarray(at, e).toString().split(' ')
    if (kind !== 'blob') throw Error('file')
    at = e + 1
    map.set(name, b.subarray(at, at + Number(len)).toString())
    at += Number(len) + 1
  }
  return map
}
const data = getTexts(tests)
let v = 0,
  n = 0,
  c = 0
const hits = []
for (const [name, text] of data) {
  const tree = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, false)
  const imps = tree.statements.filter(ts.isImportDeclaration).filter((a) => !a.importClause?.isTypeOnly)
  if (imps.some((i) => i.moduleSpecifier.text === 'vitest')) v++
  if (imps.some((i) => ['node:test', 'node:assert', 'node:assert/strict'].includes(i.moduleSpecifier.text))) n++
  const named = imps.flatMap((i) =>
    !i.importClause?.namedBindings || !ts.isNamedImports(i.importClause.namedBindings)
      ? []
      : i.importClause.namedBindings.elements
          .filter((item) => !item.isTypeOnly)
          .map((item) => [item.name.text, (item.propertyName ?? item.name).text, i.moduleSpecifier.text]),
  )
  const expect = named.filter(([, s, m]) => s === 'expect' && m === 'vitest').map(([x]) => x)
  if (!expect.length) continue
  c++
  function walk(x) {
    if (
      ts.isCallExpression(x) &&
      ts.isPropertyAccessExpression(x.expression) &&
      ['toBe', 'toEqual', 'toStrictEqual'].includes(x.expression.name.text) &&
      x.arguments.length === 1
    ) {
      const e = x.expression.expression
      const actual = ts.isCallExpression(e) && e.arguments[0]
      if (
        actual &&
        ts.isIdentifier(e.expression) &&
        expect.includes(e.expression.text) &&
        ts.isCallExpression(actual) &&
        ts.isIdentifier(actual.expression)
      ) {
        const t = named.find(([a, b, m]) => a === actual.expression.text && m.startsWith('.'))
        if (t)
          hits.push({
            name,
            row: tree.getLineAndCharacterOfPosition(actual.expression.getStart(tree)).line + 1,
            sym: t[1],
            spec: t[2],
          })
      }
    }
    ts.forEachChild(x, walk)
  }
  walk(tree)
}
console.log({
  total: tests.length,
  vitest: v,
  node: n,
  namedExpect: c,
  directComparisons: hits.length,
  files: new Set(hits.map((h) => h.name)).size,
})

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const hash = (body) => createHash('sha256').update(body).digest('hex')
const list = new Set(names)
const posix = path.posix
function target({ name, spec }) {
  if (!/^\.\.?\/[a-zA-Z0-9_./-]+$/u.test(spec)) return
  const m = posix.join(posix.dirname(name), spec)
  const candidates = [
    m,
    ...['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'].flatMap((s) => [m + s, m + '/index' + s]),
  ]
  const files = candidates.filter((f) => list.has(f) && /\.[cm]?[jt]sx?$/u.test(f) && !tests.includes(f))
  if (files.length === 1) return files[0]
}
const sources = getTexts([...new Set(hits.map(target).filter(Boolean))])
const parse = new Map()
function explicit(filename, symbol) {
  if (!parse.has(filename))
    parse.set(filename, ts.createSourceFile(filename, sources.get(filename), ts.ScriptTarget.Latest, false))
  return parse.get(filename).statements.some((s) => {
    if (
      !s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ||
      s.modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
    )
      return false
    if (ts.isFunctionDeclaration(s)) return s.name?.text === symbol && !!s.body
    if (!ts.isVariableStatement(s) || !(s.declarationList.flags & ts.NodeFlags.Const)) return false
    return s.declarationList.declarations.some(
      (d) =>
        d.name.text === symbol &&
        d.initializer &&
        (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)),
    )
  })
}
// First eligible occurrence per saved test in Git order. Choose using only #346,
// never consult the version under test to decide which inputs to measure.
const cases = new Map()
for (const hit of hits) {
  const src = target(hit)
  if (!src || cases.has(hit.name) || !explicit(src, hit.sym)) continue
  cases.set(hit.name, { ...hit, src })
}
const helper = 'staticProbeAddedForThisComparison'
const fp = hash(JSON.stringify([...cases.values()]))
const harness = path.join(process.cwd(), 'apps/desktop/electron/harness')
const { reviewNodeTests } = require(path.join(harness, 'node-test-reach.ts'))
const { extendedTestPlan } = require(path.join(harness, 'extra-tests.ts'))
const manifest = (o) =>
  Object.entries(o).map(([path, s]) => ({ path, size: Buffer.byteLength(s), mode: 420, hash: hash(s) }))
async function inspect({ src, sym, name, spec, row }, mode) {
  const test = posix.join(posix.dirname(name), 'synth-public-scope.test.ts')
  const old = { [src]: sources.get(src), [name]: data.get(name) }
  assert(!list.has(test) && !old[src].includes(helper))
  const candidate = {
    ...old,
    [src]: old[src] + '\nexport const ' + helper + ' = ' + (mode === 'other' ? '() => 1' : sym) + '\n',
    [test]:
      "import {it,expect} from 'vitest'\nimport {" +
      helper +
      " as use} from '" +
      spec +
      "'\nit('shape',()=>expect(use()).toBe(1))\n",
  }
  const files = manifest(candidate)
  const base = { files: manifest(old) }
  const tree = { files, digest: hash(JSON.stringify(files)) }
  const saved = {
    profile: { kind: 'os_sandbox', network: 'none' },
    executable: '/bin/sh',
    args: ['-c', 'corepack pnpm exec vitest run ' + name],
    timeoutMs: 900000,
  }
  const plan = { ...extendedTestPlan(saved, base.files, files), startRevision: tree.digest }
  const session = {
    binding: { executionGranted: true, includeNewTests: true, verifyRegression: true, testPlan: saved },
    objectiveVersion: 1,
    toolReceipts: [
      {
        status: 'completed',
        name: 'write_file',
        effect: 'write',
        objectiveVersion: 1,
        result: { changedPaths: [src, test] },
      },
    ],
  }
  const workspace = {
    identity: { base },
    blob: async (digest) => Buffer.from(old[base.files.find((f) => f.hash === digest).path]),
    readManifestEntry: async ({ path }) => Buffer.from(candidate[path]),
    inspect: async () => tree,
  }
  // A matching plan and successful receipt are simulated, no suite result is asserted.
  const read = []
  const review = await reviewNodeTests(
    session,
    { plan, status: 'passed', phase: 'command', exitCode: 0 },
    tree,
    workspace,
    (file) => {
      if (mode === 'denied' && file === name) throw Error('Blocked')
      read.push(file)
    },
  )
  const hint = review?.baselineCalls
  if (mode === 'denied') assert(!read.includes(name))
  if (!hint) return 'none'
  assert.deepEqual(hint.symbols, [helper])
  if (!hint.publicExamples?.length) return 'warning'
  const expected = { test: name, line: row, symbol: sym, helper }
  const examples = hint.publicExamples
  return examples.length === 1 && Object.keys(expected).every((k) => expected[k] === examples[0][k])
    ? 'located'
    : 'mismatch'
}
async function run() {
  console.log(
    JSON.stringify({ base, tree: git(['rev-parse', 'HEAD^{tree}']).trim(), cases: cases.size, caseDigest: fp }),
  )
  for (const mode of ['alias', 'other', 'denied']) {
    const counts = { none: 0, warning: 0, located: 0, mismatch: 0 }
    for (const entry of cases.values()) counts[await inspect(entry, mode)]++
    console.log(JSON.stringify({ mode, ...counts }))
  }
}
run().catch((e) => {
  console.error(e.message)
  process.exitCode = 1
})
