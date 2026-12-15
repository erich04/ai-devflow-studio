// @vitest-environment node
import { it, expect } from 'vitest'
import { codingDigest } from '../coding-candidate-workspace'
import { publicEntryPoints } from './entry-points'
import { baselineCallWarning } from './baseline-calls'

function workspace(files: Record<string, string>) {
  const entries = Object.entries(files).map(([path, body]) => ({
    path,
    mode: 0o644,
    size: Buffer.byteLength(body),
    hash: codingDigest(body),
  }))
  const reads: string[] = []
  return {
    reads,
    files: entries,
    async blob(hash: string) {
      const path = entries.find((e) => e.hash === hash)!.path
      reads.push(path)
      return Buffer.from(files[path]!)
    },
  }
}
const command = 'corepack pnpm exec vitest run src/order.test.ts'
const data = {
  'src/order.test.ts': `import {helper} from './setup'
 import type {Order} from '../types'
 import {check} from './internal'
 import {cancel as revoke,save} from './orders.js'
 import {unsafe} from '../../outside'
 // import {ignore} from './comment'
 it('allows cancellation',()=>{expect(revoke()).toBe(true)})`,
  'src/orders.ts':
    '// copied private body NEVER_EMIT\nexport const save=()=>1\nexport function cancel(){return false}',
  'types.ts': 'export type Order=string',
  'src/setup.ts': 'export function helper(){}',
  'src/internal.ts': 'export function check(){}',
  'src/comment.ts': 'export const ignore=true',
  'outside.ts': 'export const unsafe=true',
}
const allow = (path: string) => {
  if (path === 'src/internal.ts') throw Error('Excluded')
}
it('finds verified import and declaration lines first without exposing a copied source, exclusions or a type-only edge', async () => {
  const fs = workspace(data)
  const value = await publicEntryPoints(
    fs,
    allow,
    command,
    'Make cancel work on saved orders.',
    new AbortController().signal,
  )
  expect(value?.links[0]).toEqual({
    test: 'src/order.test.ts',
    importLine: 4,
    path: 'src/orders.ts',
    symbol: 'cancel',
    line: 3,
  })
  expect(JSON.stringify(value)).not.toMatch(/NEVER_EMIT|check|internal|types|outside|comment/)
  expect(fs.reads).not.toContain('src/internal.ts')
  expect(fs.reads).not.toContain('types.ts')
})
it('skips nonliteral commands, invalid imports and blocked suites, never running repository code', async () => {
  const fs = workspace(data),
    signal = new AbortController().signal
  for (const text of [
    'npm test',
    command + ' --watch',
    command + '; echo hello',
    command.replace('src', '../src'),
  ]) {
    expect(await publicEntryPoints(fs, allow, text, 'check', signal)).toBeUndefined()
  }
  expect(
    await publicEntryPoints(
      fs,
      () => {
        throw Error('excluded')
      },
      command,
      'check',
      signal,
    ),
  ).toBeUndefined()
  expect(fs.reads).toHaveLength(0)
  const missing = workspace({
    'src/order.test.ts': "import {ghost} from './orders'",
    'src/orders.ts': 'export const active=true',
  })
  expect(await publicEntryPoints(missing, allow, command, 'ghost', signal)).toBeUndefined()
})

function warning(
  source: string,
  imports: string,
  denied = '',
  target = 'test/new.test.ts',
  entry = "export * from './order'",
) {
  return reviewFixture(
    { 'lib/index.ts': entry, 'lib/order.ts': source },
    { 'lib/order.ts': source + '\nexport const cancel=()=>true', [target]: imports },
    [target],
    denied,
  )
}

function reviewFixture(
  before: Record<string, string>,
  changed: Record<string, string>,
  targets: string[],
  denied = '',
) {
  const b = workspace(before)
  const after = workspace({ ...before, ...changed })
  const reads: string[] = []
  const check = async () =>
    baselineCallWarning(
      b,
      after.files,
      async (path) => {
        reads.push(path)
        const current = after.files.find((f) => f.path === path)!
        return { hash: current.hash, bytes: await after.blob(current.hash) }
      },
      (path) => {
        if (path === denied) throw Error('Denied')
      },
      targets,
    )
  return { check, reads, base: b }
}

it.each([
  "export function cancel(){}; export * from './order'",
  "export const cancel=()=>false; export * from './order'",
  "export {other as cancel} from './older'; export * from './order'",
  "export {cancel} from './older'; export * from './order'",
  "export * from './older'; export * from './order'",
])('abstains on intercepted or ambiguous wildcard forwarding through %s', async (entry) => {
  const uses = "import * as api from '../lib/index'; api.cancel()"
  expect(await warning('', uses, undefined, undefined, entry).check()).toBeUndefined()
})

it('does not pick a module by extension order in an ambiguous import', async () => {
  const lib = { 'lib/order.ts': '', 'lib/order.js': 'export function cancel(){}' }
  const check = (spec: string) =>
    reviewFixture(
      lib,
      {
        'lib/order.ts': 'export function cancel(){}',
        'new.test.ts': "import * as api from './lib/" + spec + "';api.cancel()",
      },
      ['new.test.ts'],
    ).check()
  expect(await check('order')).toBeUndefined()
  expect(await check('order.ts')).toMatchObject({ symbols: ['cancel'] })
  expect(await check('order.js')).toBeUndefined()
})

it('gives direct calls across the selected files priority over namespace exploration', async () => {
  const tests = ['a.test.mjs', 'b.test.mjs']
  const earlier = Array.from(
    { length: 13 },
    (_, i) => 'import * as m' + i + " from './m" + i + ".mjs'; m" + i + '.choose()',
  ).join('\n')
  const modules = Object.fromEntries(
    Array.from({ length: 13 }, (_, i) => ['m' + i + '.mjs', 'export const choose=()=>42']),
  )
  const fixture = reviewFixture(
    modules,
    {
      'a.test.mjs': earlier,
      'b.test.mjs': "import {sum} from './new.mjs'; sum()",
      'new.mjs': 'export const sum=()=>5',
    },
    tests,
  )
  expect(await fixture.check()).toMatchObject({ symbols: ['sum'] })
  expect(fixture.reads.length + fixture.base.reads.length).toBeLessThanOrEqual(14)
})

it('checks through the eighth selected test within the same source budget', async () => {
  const tests = Array.from({ length: 8 }, (_, i) => i + '.test.mjs')
  const earlier = Object.fromEntries(tests.slice(0, 7).map((p) => [p, 'void 0']))
  const f = reviewFixture(
    {},
    {
      ...earlier,
      '7.test.mjs': "import * as items from './new.mjs'; items.total()",
      'new.mjs': 'export function total(){}',
    },
    tests,
  )
  expect(await f.check()).toMatchObject({ symbols: ['total'] })
  expect(f.reads.length + f.base.reads.length).toBeLessThanOrEqual(14)
})

it('warns about calling a newly introduced export in new tests, including one barrel and aliases', async () => {
  for (const path of ['../lib/order', '../lib/index']) {
    const r = warning(
      'export function existing(){} // NEVER_EMIT',
      "import {cancel as execute} from '" + path + "'; it('works',()=>expect(execute()).toBe(true))",
    )
    const hint = await r.check()
    expect(hint).toMatchObject({ symbols: ['cancel'] })
    expect(hint?.action).toMatch(/original implementation/)
    expect(JSON.stringify(hint)).not.toMatch(/NEVER_EMIT|test\/|lib\//)
  }
})
it('traces a namespace method to the changed module, including aliases and one public forwarder', async () => {
  const cases = [
    ["import * as orders from '../lib/order'; orders.cancel()", ''],
    ["import { api as orders } from '../lib/index'; orders.cancel()", "export * as api from './order.ts'"],
    [
      "import { api } from '../lib/index'; function run(){ return api.cancel() }",
      "export const api = await import('./order.ts')",
    ],
  ]
  for (const [source, entry] of cases) {
    const result = warning('export function existing(){} // NEVER_EMIT', source!, undefined, undefined, entry)
    const hint = await result.check()
    expect(hint?.symbols).toEqual(['cancel'])
    expect(JSON.stringify(hint)).not.toMatch(/NEVER_EMIT|test\/|lib\//)
  }
})
it('retains direct import warnings when a preceding namespace has many unrelated calls', async () => {
  const input =
    "import * as api from '../lib/index'; import { cancel } from '../lib/order';\n" +
    Array.from({ length: 22 }, (_, i) => 'api.extra' + i + '();').join('\n') +
    '\ncancel()'
  expect(await warning('', input).check()).toMatchObject({ symbols: ['cancel'] })
})

it('ignores unrelated properties, shadowed imports, unresolved forwarding and optional calls', async () => {
  const bridge = "export const api = await import('./order.ts')"
  for (const source of [
    "import * as api from '../lib/order'; const other={cancel(){}};other.cancel()",
    "import * as api from '../lib/order'; function run(api){api.cancel()}",
    "import {api} from '../lib/index'; const run=({api})=>api.cancel()",
    "import type * as api from '../lib/order';api.cancel()",
    "import * as api from '../lib/order';api.cancel?.()",
    "import {api} from '../lib/index';api[fn]()",
    "import {api} from '../lib/index';void api.cancel",
    "import {api} from '../lib/index';api.existing()",
    "import {api} from '../lib/index';api.orders.cancel()",
    "import {api} from '../lib/index';api?.cancel()",
  ])
    expect(
      await warning('export function existing(){}', source, undefined, undefined, bridge).check(),
    ).toBeUndefined()
  const call = "import {api} from '../lib/index';api.cancel()"
  for (const entry of [
    'export const api={cancel(){}}',
    'export const api=await import(moduleName)',
    "const api=await import('./order.ts')",
    "export const other=await import('./order.ts')",
    "export let api=await import('./order.ts')",
    "export const api=import('./order.ts')",
    "export const api=await import('not-local')",
    "export type * as api from './order'",
  ])
    expect(await warning('', call, undefined, undefined, entry).check()).toBeUndefined()
  for (const path of ['lib/index.ts', 'lib/order.ts']) {
    const restricted = warning('', call, path, undefined, bridge)
    expect(await restricted.check()).toBeUndefined()
    expect(restricted.reads).not.toContain(path)
    expect(restricted.base.reads).not.toContain(path)
  }
})

it('leaves established imports, type references, shadows, non-tests, and restricted files alone', async () => {
  const uses = "import {cancel} from '../lib/order';cancel()"
  const base = 'export const saved=true'
  for (const item of [
    warning('export const cancel=1', uses),
    warning("export {cancel} from './legacy'", uses),
    warning("export * from './legacy'", uses),
    warning(base, "import type {cancel} from '../lib/order'; type T=cancel"),
    warning(base, "import {cancel} from '../lib/order'; const fn=()=>cancel"),
    warning(base, "import {cancel} from '../lib/order'; function f(cancel:()=>void){cancel()}"),
    warning(base, uses, '', 'src/actual.ts'),
  ]) {
    expect(await item.check()).toBeUndefined()
  }
  const hidden = warning(base, uses, 'lib/order.ts')
  expect(await hidden.check()).toBeUndefined()
  expect(hidden.reads).not.toContain('lib/order.ts')
  expect(hidden.base.reads).not.toContain('lib/order.ts')
})

it('puts the baseline warning on the actual write receipt without executing commands or blocking the edit', async () => {
  const { codingHarnessFixture, codingToolReply } = await import('../native-coding-test-fixture')
  const { rm } = await import('node:fs/promises')
  const actions = [
    codingToolReply('add', 'write_file', {
      path: 'new-helper.ts',
      content: 'export function newer(){return true}',
      expectedHash: '',
    }),
    codingToolReply('assert', 'write_file', {
      path: 'new-helper.test.ts',
      content: "import {newer} from './new-helper'; it('returns true',()=>expect(newer()).toBe(true))",
      expectedHash: '',
    }),
    codingToolReply('stop', 'report_blocked', { reason: 'Inspect two write receipts.' }),
  ]
  let index = 0
  const fixture = await codingHarnessFixture(
    async () => actions[index++] ?? codingToolReply('stop2', 'report_blocked', { reason: 'Unexpected request.' }),
    undefined,
    {},
    undefined,
    { mode: 'agent', userInstruction: 'Add a new implementation and a separate regression test file.' },
  )
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    const saved = await fixture.store.getNativeCodingSession('native-coding')
    const writes = saved?.toolReceipts.filter((r) => r.name === 'write_file')
    expect(writes).toHaveLength(2)
    expect(writes?.[0]?.result).not.toHaveProperty('baselineCalls')
    expect(writes?.[1]?.result).toMatchObject({
      changedPaths: ['new-helper.test.ts'],
      baselineCalls: { symbols: ['newer'] },
    })
    expect(saved?.toolReceipts.some((r) => r.effect === 'command')).toBe(false)
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true })
  }
}, 30000)

it('shows the private Node author a root-relative dynamic import from the visible public test', async () => {
  const { rootImportExample } = await import('./entry-points')
  const files = [
    {
      path: 'tests/basic.test.mjs',
      content:
        "import test from 'node:test'\nimport type { Info } from '../src/types.ts'\nimport './init.mjs'\nimport { count } from '../src/counter.mjs'",
    },
    { path: 'src/types.ts', content: 'export type Info = number' },
    { path: 'tests/init.mjs', content: 'export {}' },
    { path: 'src/counter.mjs', content: 'export const count = (v) => v.length' },
  ]
  const cmd = 'node --test tests/basic.test.mjs'
  expect(rootImportExample(cmd, files)).toBe("const api = await import('./src/counter.mjs');")
  expect(rootImportExample(cmd, files.slice(0, -1))).toBeUndefined()
  expect(rootImportExample('node --test', files)).toBeUndefined()
  expect(rootImportExample('vitest run tests/basic.test.mjs', files)).toBeUndefined()
})

it('never gives a code example derived from fixture text, an unsafe literal or a different test', async () => {
  const { rootImportExample } = await import('./entry-points')
  for (const target of [
    'private.test.mjs',
    "quotes'file.mjs",
    '.env.mjs',
    '../outside.mjs',
    'missing.mjs?filename=other',
    'secret.mjs#other',
  ]) {
    const files = [
      { path: 'basic.test.mjs', content: 'import { value } from "./' + target + '"' },
      { path: target, content: 'export const value = 7' },
      { path: 'safe.mjs', content: 'export const one = 1' },
      { path: 'other.test.mjs', content: "import {one} from './safe.mjs'" },
    ]
    expect(rootImportExample('node --test basic.test.mjs', files)).toBeUndefined()
  }
})
