// @vitest-environment node
import { it, expect } from 'vitest'
import { codingDigest } from '../coding-candidate-workspace'
import { baselineCallWarning } from './baseline-calls'

const test = 'basket/coupon.test.mjs'
const control = 'public/basket.test.mjs'
const source = 'basket/cart.mjs'
const original = {
  [control]: `import {total as calculate} from '../basket/cart.mjs'
 import check from 'node:assert/strict' // private note NEVER_SHARE
 check.strictEqual(calculate({coupon:'SALE'}),2)`,
  [source]: 'export function total(){ return 2 }',
}
const updated = {
  [source]: 'export function total(){ return discount(2) }\nexport function discount(x){return x-1}',
  [test]: "import {discount} from './cart.mjs';discount(2)",
}

async function hints(
  base: Record<string, string>,
  changed: Record<string, string>,
  controls: string[],
  deny: string[] = [],
  selected: string[] = [test],
) {
  const next = { ...base, ...changed }
  const manifest = (data: Record<string, string>) =>
    Object.entries(data).map(([path, body]) => ({
      path,
      mode: 0o644,
      size: Buffer.byteLength(body),
      hash: codingDigest(body),
    }))
  const before = manifest(base)
  const reads: string[] = []
  const warning = await baselineCallWarning(
    {
      files: before,
      blob: async (hash) => {
        const file = before.find((e) => e.hash === hash)!.path
        reads.push(file)
        return Buffer.from(base[file]!)
      },
    },
    manifest(next),
    async (file) => {
      reads.push(file)
      if (deny.includes(file) || !next[file]) throw Error('Unavailable')
      return { hash: codingDigest(next[file]!), bytes: Buffer.from(next[file]!) }
    },
    (file) => {
      if (deny.includes(file)) throw Error('Denied')
    },
    selected,
    controls,
  )
  return { reads, warning }
}

it('links a newly introduced helper to a call in an unchanged saved test, without source text', async () => {
  const { warning } = await hints(original, updated, [control])
  expect(warning).toMatchObject({
    symbols: ['discount'],
    publicExamples: [{ helper: 'discount', test: control, line: 3, symbol: 'total' }],
  })
  expect(JSON.stringify(warning)).not.toMatch(/NEVER_SHARE|SALE|calculate/)
})

it('does not let unrelated exports in the same module crowd out a direct caller', async () => {
  const others = 'export const shipped = () => 0, available = () => 1\n'
  const base = {
    [source]: others + original[source],
    [control]: `import {shipped, available, total} from '../basket/cart.mjs'
import check from 'node:assert/strict'
check.equal(shipped(), 0)
check.equal(available(), 1)
check.equal(total(), 2)`,
  }
  const { warning } = await hints(base, { ...updated, [source]: others + updated[source] }, [control])
  expect(warning?.publicExamples).toEqual([{ helper: 'discount', symbol: 'total', test: control, line: 5 }])
})

it('matches the imported facade even if an existing wrapper exposes the helper namespace', async () => {
  const facade = 'basket/api.mjs',
    impl = 'basket/private-cart.mjs'
  const base = {
    [control]:
      "import * as a from 'node:assert';import {checkout} from '../basket/api.mjs';a.deepEqual(checkout(2),1)",
    [facade]: "export const engine=await import('./private-cart.mjs');export const checkout=x=>engine.total(x)",
    [impl]: original[source],
  }
  const edit = { [impl]: updated[source], [test]: "import {engine} from './api.mjs';engine.discount(2)" }
  expect((await hints(base, edit, [control])).warning).toMatchObject({
    symbols: ['discount'],
    publicExamples: [{ helper: 'discount', test: control, line: 1, symbol: 'checkout' }],
  })
})

it('requires a callable or an explicit alias, and follows only the aliased export', async () => {
  const extra = 'export const shipping = () => 2;'
  const base = {
    [source]: extra + original[source],
    [control]: `import assert from 'node:assert/strict'
import {shipping, total} from '../basket/cart.mjs'
assert.equal(shipping(), 2)
assert.equal(total(), 2)`,
  }
  const alias = { ...updated, [source]: base[source] + ';export const discount=total' }
  expect((await hints(base, alias, [control])).warning?.publicExamples).toEqual([
    { helper: 'discount', symbol: 'total', test: control, line: 4 },
  ])
  const invalid = {
    ...updated,
    [source]: extra + 'export function total(f){return f ? discount(f) : 2}; export const discount=0',
  }
  const { warning } = await hints(base, invalid, [control])
  expect(warning?.symbols).toEqual(['discount'])
  expect(warning).not.toHaveProperty('publicExamples')
})

it.each([
  'export const total=(()=>((discount))(2)); export const discount=(x=>x-1)',
  'export const total=(function(){return discount(2)}); export function discount(v){return v-1}',
  'export const total=()=>{const f=function discount(){};return discount(2)};export const discount=v=>v-1',
  'export function total(){const x=class discount{};return discount(2)} export const discount=v=>v-1',
])('recognizes a direct call even with grouping or a private expression name %#', async (body) => {
  const { warning } = await hints(original, { ...updated, [source]: body }, [control])
  expect(warning?.publicExamples).toEqual([{ helper: 'discount', symbol: 'total', test: control, line: 3 }])
})

it('follows a direct invocation of an alias to another explicit function', async () => {
  const compute = 'export const compute=x=>x;'
  const candidate = compute + 'export const discount=compute;export function total(){return discount(2)}'
  const base = { ...original, [source]: compute + original[source] }
  const { warning } = await hints(base, { ...updated, [source]: candidate }, [control])
  expect(warning?.publicExamples).toEqual([{ helper: 'discount', symbol: 'total', test: control, line: 3 }])
})

it.each([
  'total = () => 2',
  '(total as typeof total) = () => 2',
  'total ||= () => 2',
  'total++',
  'discount = x=>x',
  ';[total] = [()=>2]',
  ';({compute: total}={compute:()=>2})',
  'for(total of [()=>2]){}',
  'function change(){total=()=>2};change()',
])('leaves the warning alone when a function binding might have been replaced %#', async (assignment) => {
  const candidate = { ...updated, [source]: updated[source] + ';' + assignment }
  const { warning } = await hints(original, candidate, [control])
  expect(warning?.symbols).toEqual(['discount'])
  expect(warning).not.toHaveProperty('publicExamples')
})

it('does not confuse object updates with a replacement of the exported binding', async () => {
  const candidate = { ...updated, [source]: updated[source] + '; const cart={}; cart.total=2; total.precision=2' }
  const { warning } = await hints(original, candidate, [control])
  expect(warning?.publicExamples).toEqual([{ helper: 'discount', symbol: 'total', test: control, line: 3 }])
})

it('does not use unrelated test suites, denied files or tests changed after the plan', async () => {
  const none = await hints(original, updated, [])
  const denied = await hints(original, updated, [control], [control])
  const stale = await hints(original, { ...updated, [control]: original[control] + '\n//edited' }, [control])
  for (const { reads, warning } of [none, denied, stale]) {
    expect(warning?.symbols).toEqual(['discount'])
    expect(warning).not.toHaveProperty('publicExamples')
    expect(reads).not.toContain(control)
  }
})

it.each([
  "import {total} from '../other/cart.mjs';assert.equal(total(),2)",
  "import {total} from '../basket/cart.mjs';total()",
  "import {total} from '../basket/cart.mjs';assert.equal(2,total())",
  "import {total} from '../basket/cart.mjs';function verify(assert){assert.equal(total(),2)}",
  "import {total} from '../basket/cart.mjs';assert.equal(transform(total()),2)",
  "import {total} from '../basket/cart.mjs';assert.rejects(total())",
  "import {total} from '../basket/cart.mjs';fixture.deepEqual(total(),2)",
  "import {total} from '../basket/cart.mjs';assert.equal?.(total(),2)",
  "import {total} from '../basket/cart.mjs';assert.equal(total?.(),2)",
  "import {total} from '../basket/cart.mjs';assert.strictEqual(total())",
  "import {total} from '../basket/cart.mjs';void total",
  "import type {total} from '../basket/cart.mjs';assert.equal(total(),2)",
  "import {total as fn} from '../basket/cart.mjs';function helper(fn){assert.equal(fn(),2)}",
  "import {total} from '../basket/cart.mjs';total?.()",
  "import {unknown} from '../basket/cart.mjs';assert.equal(unknown(),2)",
])('abstains on nonmatching, uncalled or ambiguous imports in public controls %#', async (body) => {
  const { warning } = await hints(
    {
      ...original,
      [control]: "import assert from 'node:assert/strict';" + body,
      'other/cart.mjs': original[source],
    },
    updated,
    [control],
  )
  expect(warning?.symbols).toEqual(['discount'])
  expect(warning).not.toHaveProperty('publicExamples')
})

it('requires the same export to remain available in the current file', async () => {
  const { warning } = await hints(
    original,
    { ...updated, [source]: 'export const total=1;export const discount=()=>0' },
    [control],
  )
  expect(warning).not.toHaveProperty('publicExamples')
})

it('reads at most four explicit controls from the remaining byte allowance', async () => {
  const first = Array.from({ length: 4 }, (_, i) => 'public/suite-' + i + '.test.mjs')
  const base = { ...original, ...Object.fromEntries(first.map((path) => [path, '// empty'])) }
  const capped = await hints(base, updated, [...first, control])
  const oversized = await hints({ ...original, [control]: original[control] + ' '.repeat(768 * 1024) }, updated, [
    control,
  ])
  for (const { reads, warning } of [capped, oversized]) {
    expect(warning?.symbols).toEqual(['discount'])
    expect(warning).not.toHaveProperty('publicExamples')
    expect(reads).not.toContain(control)
  }
})

it('does not read additional public file bodies when no new function has been called', async () => {
  const { reads, warning } = await hints(
    original,
    { ...updated, [test]: "import {total} from './cart.mjs'; total()" },
    [control],
  )
  expect(warning).toBeUndefined()
  expect(reads).not.toContain(control)
})

it('offers at most two deduplicated entry points, never a fixture or the expected result', async () => {
  const all = 'export const x=()=>2,y=()=>3,z=()=>4'
  const base = {
    [source]: all,
    [control]: `import check from 'node:assert'
import {x,y,z} from '../basket/cart.mjs'
const fixture=z()
check.equal(x(),2)
check.equal(x(),z())
check.strictEqual(y(),3)
check.equal(z(),4)`,
  }
  const unrelated = await hints(base, { [source]: all + ';export const discount=()=>3', [test]: updated[test] }, [
    control,
  ])
  expect(unrelated.warning?.symbols).toEqual(['discount'])
  expect(unrelated.warning).not.toHaveProperty('publicExamples')
  const related =
    'export const x=()=>discount(2), y=()=>discount(3), z=()=>discount(4); export const discount=v=>v'
  const result = await hints(base, { [source]: related, [test]: updated[test] }, [control])
  expect(result.warning?.publicExamples).toEqual([
    { helper: 'discount', symbol: 'x', line: 4, test: control },
    { helper: 'discount', symbol: 'y', line: 6, test: control },
  ])
})

it.each([
  'export function total(discount){return discount(2)}',
  'export function total({fn:discount}){return discount(2)}',
  'export const total = function discount(){return discount(2)}',
  'export const total = () => {const discount=x=>x; return discount(2)}',
  'export function total(){function discount(x){return x}; return discount(2)}',
  'export const total = () => {const defer=()=>discount(2); return 1}',
  'export const total = () => ({discount(){return 1}}).discount(2)',
  'export const total = () => discount?.(2)',
  'export function total(){try{return 1}catch(discount){return discount(2)}}',
])('does not use a shadowed or indirect reference to a new local helper %#', async (declaration) => {
  const candidate = { ...updated, [source]: declaration + '; export function discount(x){return x}' }
  const { warning } = await hints(original, candidate, [control])
  expect(warning?.symbols).toEqual(['discount'])
  expect(warning).not.toHaveProperty('publicExamples')
})

it('does not attribute ambiguous helpers to either of two caller modules', async () => {
  const base = { ...original, 'basket/other.mjs': original[source] }
  const edit = {
    ...updated,
    'basket/other.mjs': updated[source],
    [test]: updated[test] + ";import {discount as next} from './other.mjs';next()",
  }
  const { warning } = await hints(base, edit, [control])
  expect(warning?.symbols).toEqual(['discount'])
  expect(warning).not.toHaveProperty('publicExamples')
})

it('ignores functions with only a default export', async () => {
  const base = { ...original, [source]: 'export default function total(){return 0}' }
  const { warning } = await hints(base, updated, [control])
  expect(warning?.symbols).toEqual(['discount'])
  expect(warning).not.toHaveProperty('publicExamples')
})

it('does not assign an example to the first of several new helpers on the same module', async () => {
  const changes = {
    [source]: updated[source] + ';export const tax=()=>0',
    [test]: "import {discount,tax} from './cart.mjs'; discount(2); tax()",
  }
  const { warning } = await hints(original, changes, [control])
  expect(warning?.symbols).toEqual(['discount', 'tax'])
  expect(warning).not.toHaveProperty('publicExamples')
})

it('can still verify a stable old export on an edited module with a new forwarded helper', async () => {
  const target = 'basket/tools.mjs'
  const base = { ...original, [target]: 'export const convert=()=>2' }
  const changes = {
    [source]: original[source] + ";export {discount} from './tools.mjs'",
    [target]: 'export const discount=()=>0',
    [test]: updated[test],
  }
  const { warning } = await hints(base, changes, [control])
  expect(warning?.publicExamples).toEqual([{ helper: 'discount', test: control, symbol: 'total', line: 3 }])
})

it('does not assume a sole origin if a same-named call targets an unreadable or oversized module', async () => {
  const extra = 'basket/unseen.mjs'
  const other = updated[test] + ";import {discount as next} from './unseen.mjs';next()"
  const base = { ...original, [extra]: original[source] }
  for (const [content, deny] of [
    [updated[source], [extra]],
    [' '.repeat(768 * 1024) + updated[source], []],
  ] as const) {
    const { warning, reads } = await hints(
      base,
      { ...updated, [test]: other, [extra]: content },
      [control],
      [...deny],
    )
    expect(warning?.symbols).toEqual(['discount'])
    expect(warning).not.toHaveProperty('publicExamples')
    expect(reads).not.toContain(extra)
  }
})

it.each(['?', '#', '%2f', '\\'])('does not treat a URL delimiter as a path segment %#', async (delimiter) => {
  const module = '../other.mjs' + delimiter + 'x/../basket/cart.mjs'
  const bad = original[control].replace('../basket/cart.mjs', module)
  const { warning } = await hints({ ...original, [control]: bad, 'other.mjs': original[source] }, updated, [
    control,
  ])
  expect(warning).not.toHaveProperty('publicExamples')
  const badTest = updated[test].replace('./cart.mjs', './other.mjs' + delimiter + 'x/../cart.mjs')
  const second = await hints(
    { ...original, 'basket/other.mjs': original[source] },
    { ...updated, [test]: badTest },
    [control],
  )
  expect(second.warning?.publicExamples).toBeUndefined()
})

it.each([
  ["import {strictEqual as compare} from 'node:assert/strict'", 'compare'],
  ["import {strict as compare} from 'node:assert'", 'compare.equal'],
  ["import {deepEqual} from 'node:assert'", 'deepEqual'],
])('recognizes aliased or named equality assertions %#', async (declaration, name) => {
  const body = declaration + ";import {total as t} from '../basket/cart.mjs';" + name + '(t(),2)'
  const { warning } = await hints({ ...original, [control]: body }, updated, [control])
  expect(warning?.publicExamples).toEqual([{ symbol: 'total', helper: 'discount', test: control, line: 1 }])
})

it.each([
  "import {strictEqual as eq} from 'node:assert';function run(eq){eq(total(),2)}",
  "import {strictEqual as eq} from './checks.mjs';eq(total(),2)",
  "import type {deepEqual} from 'node:assert';deepEqual(total(),2)",
  "import {type deepEqual} from 'node:assert';deepEqual(total(),2)",
  "import {notEqual as eq} from 'node:assert';eq(total(),2)",
])('does not follow a shadowed, type-only or unrelated comparison %#', async (suffix) => {
  const body = "import {total} from '../basket/cart.mjs';" + suffix
  const { warning } = await hints({ ...original, [control]: body }, updated, [control])
  expect(warning).not.toHaveProperty('publicExamples')
})

it('keeps the warning but drops examples when another selected test cannot be inspected', async () => {
  const second = 'basket/other.test.mjs'
  const { reads, warning } = await hints(
    original,
    { ...updated, [second]: "import {discount} from './different';discount()" },
    [control],
    [second],
    [test, second],
  )
  expect(warning?.symbols).toEqual(['discount'])
  expect(warning).not.toHaveProperty('publicExamples')
  expect(reads).not.toContain(control)
})

it('does not infer uniqueness from an incomplete scan of imported calls', async () => {
  const imports = Array.from({ length: 15 }, (_, i) => 'import {x' + i + "} from './lib.mjs';x" + i + '()')
  const content = [updated[test], ...imports, "import {discount as deal} from './other.mjs'; deal()"].join(';\n')
  const { warning } = await hints(original, { ...updated, [test]: content }, [control])
  expect(warning?.symbols).toEqual(['discount'])
  expect(warning).not.toHaveProperty('publicExamples')
})
