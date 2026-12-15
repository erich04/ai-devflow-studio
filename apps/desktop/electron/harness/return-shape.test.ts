// @vitest-environment node
import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { codingDigest } from '../coding-candidate-workspace'
import { codingHarnessFixture, codingToolReply as call } from '../native-coding-test-fixture'
import { developmentState } from './development'
import { isolatedTypes } from './type-preview'
import { preserveReturnShape } from './instructions'
import type { NativeCodingSession } from '../native-coding-session'

const original = `export class Catalog {
  private rows = new Map<string, { item: { price: number }; quantity: number }>()
  get(key: string) {
    return this.rows.get(key)
  }
}`
const edited = original.replace('get(key: string) {', 'get(key: string, discounted = false) {').replace(
  'return this.rows.get(key)',
  `const row = this.rows.get(key)
    if (!discounted || !row) return row
    return { ...row, privatePrice: row.item.price / 2 }`,
)
const corrected = edited.replace('privatePrice: row.item.price / 2', 'item: { price: row.item.price / 2 }')

it.runIf(process.platform === 'darwin')(
  'points to the first divergent return on a clean write and retires the advisory on repair',
  async () => {
    const path = 'catalog.ts'
    const calls = [
      call('read', 'read_file', { path }),
      call('changed', 'write_file', { path, content: edited, expectedHash: codingDigest(original) }),
      call('repaired', 'write_file', { path, content: corrected, expectedHash: codingDigest(edited) }),
      call('check', 'run_test_plan', { waitMs: 9000 }),
    ]
    const messages: string[] = []
    const f = await codingHarnessFixture(
      async (req) => {
        messages.push(String(req.messages.at(-1)?.content))
        return calls.shift() ?? call('done', 'report_blocked', { reason: 'end' })
      },
      'node --test catalog.test.mjs',
      {},
      undefined,
      {
        mode: 'agent',
        userInstruction: 'Support discounted prices. Keep the existing return shape and units.',
        baselineFiles: {
          [path]: original,
          'catalog.test.mjs': "import { Catalog } from './catalog.ts'\nnew Catalog().get('example')\n",
        },
      },
    )
    try {
      await f.authorize({ profile: 'os_sandbox', network: 'none', includeNewTests: true })
      await f.executor.settled('coding')
      const session = (await f.store.getNativeCodingSession('native-coding'))!
      const results = session.toolReceipts.map((r) => r.result)
      expect(results[3]).toMatchObject({ status: 'passed', exitCode: 0 })
      expect(results[1]).toMatchObject({ sourceDiagnostics: [{ status: 'no_syntax_errors' }] })
      const preview = {
        scope: 'return_shape',
        hash: codingDigest(edited),
        issues: [{ line: 6, column: 12, added: 1, removed: 0 }],
      }
      expect((results[1] as { typePreview: unknown }).typePreview).toEqual(preview)
      const snapshot = structuredClone(session)
      snapshot.toolReceipts = snapshot.toolReceipts.slice(0, 2)
      const advice = developmentState(snapshot, 10)
      expect(advice.next).toBe('inspect_types')
      expect(advice.action).toContain('catalog.ts:6:12')
      expect(advice.action).toContain('return shape')
      expect(advice.action).not.toMatch(/privatePrice|quantity|TS\d+/u)
      expect(advice).not.toHaveProperty('failure')
      expect(advice).not.toHaveProperty('publicRun')
      expect(messages[2]).toContain(advice.action)
      expect(results[2]).not.toHaveProperty('typePreview')
      expect(messages[3]).not.toContain(advice.action)
      const write = snapshot.toolReceipts[1]!
      for (const invalid of [
        { ...preview, hash: '0'.repeat(64) },
        { ...preview, issues: [{ line: 6, column: 12, added: 'unsafe', removed: 1 }] },
        { ...preview, issues: [{ line: 6, column: 12, added: 0, removed: 0 }] },
      ]) {
        write.result = { ...(results[1] as object), typePreview: invalid }
        expect(developmentState(snapshot, 10).next).not.toBe('inspect_types')
      }
    } finally {
      await f.store.close()
      await rm(f.root, { recursive: true, force: true })
    }
  },
  30000,
)

function request(userInstruction: string) {
  return { objectiveVersion: 1, binding: { context: { brief: { userInstruction } } } } as NativeCodingSession
}

it('matches explicit current instructions only and ignores examples, quotes and delegated work', () => {
  for (const text of [
    '请保持现有返回值结构不变。',
    'Preserve the output structure.',
    '修复折扣计算并保持返回结构不变。',
    'Fix discounts and preserve the return shape.',
  ])
    expect(preserveReturnShape(request(text))).toBe(true)
  for (const text of [
    'Change the output structure.',
    'Do not keep the return shape.',
    'Do not fix discounts and preserve the return shape.',
    '无需修复折扣计算并保持返回结构不变。',
    'If possible, preserve the output shape.',
    'Should we keep the return shape?',
    '“保留返回结构”',
    '示例\n> 保留现有返回值结构',
    '```txt\nKeep the return shape.\n```',
    'Keep the return shape flexible.',
    'Keep the original return shape only in the UI if possible.',
  ])
    expect(preserveReturnShape(request(text)), text).toBe(false)
  const session = request('Preserve the output shape.')
  expect(preserveReturnShape({ ...session, objectiveVersion: 2 })).toBe(false)
  expect(preserveReturnShape({ ...session, parent: {} } as NativeCodingSession)).toBe(false)
})

function compare(before: string, after: string, options: { read?: boolean; instruction?: string } = {}) {
  const path = 'catalog.ts'
  const entry = { path, hash: codingDigest(before), size: Buffer.byteLength(before), mode: 0o644 }
  const session = request(options.instruction ?? '请保持返回结构不变。')
  session.toolReceipts =
    options.read === false
      ? []
      : [
          {
            id: 'read-catalog',
            inputDigest: codingDigest(JSON.stringify({ path })),
            name: 'read_file',
            effect: 'read',
            status: 'completed',
            objectiveVersion: 1,
            input: { path },
            result: { path, content: before, hash: entry.hash },
          },
        ]
  return isolatedTypes(
    path,
    after,
    codingDigest(after),
    entry,
    async () => Buffer.from(before),
    undefined,
    session,
  )
}

it('compares public branch types, including flattened properties and assertions, without running the code', async () => {
  const fn = (expression: string) =>
    'throw new Error("never execute")\nexport function find(id: number) {\n  return ' + expression + '\n}'
  const before = fn('id ? { item: { cost: id, tax: 1 }, qty: 1 } : undefined')
  const moved = fn('id ? { cost: id, tax: 1, qty: 1 } : undefined')
  expect(await compare(before, moved)).toMatchObject({
    scope: 'return_shape',
    issues: [{ line: 3, column: 10, removed: 1, added: 2 }],
  })
  const widened = fn('undefined as { item: {cost: number; tax: number}; qty: number; alias: string } | undefined')
  expect(await compare(before, widened)).toMatchObject({ issues: [{ removed: 0, added: 1 }] })
  expect(await compare(before, moved, { read: false })).toBeUndefined()
  expect(await compare(before, moved, { instruction: 'Flatten the result.' })).toBeUndefined()
  expect(await compare(before, fn('id.doesNotExist'))).toMatchObject({
    scope: 'isolated_strict',
    issues: [{ code: 2339 }],
  })
}, 12000)

it('does not assign a stable set of fields to mixed results, private helpers or arbitrary dictionaries', async () => {
  const prior = 'export function get(x: number) { return { a: x } }'
  const changed = prior.replace('a:', 'b:')
  for (const text of [
    'export function get(x: number) { if (x > 1) return { a: x }; return { c: x } }',
    'export function get(x: number) { return x ? { a: x } : { c: x } }',
    'export function get(x: number) { return {} as Record<string, number> }',
    'export function get(x: number) { return { a: x, b: x } as any }',
    'export function get(x: number) { return { a: x, b: x } as { a: number; b?: number } }',
    'export function get(x: number) { return [{ a: x }] }',
    'export function get(x: number) { return x.missing }',
  ])
    expect(await compare(text, changed), text).toBeUndefined()
  const nested = prior.replace('return', 'const inner = () => { return { b: x } }; return')
  expect(await compare(prior, nested)).toBeUndefined()
  const hidden = original.replace('  get(', '  private get(')
  expect(await compare(hidden, edited.replace('  get(', '  private get('))).toBeUndefined()
}, 18000)

it('covers exported arrow functions and function expressions without claiming internal callbacks', async () => {
  for (const implementation of ['() => ({ item: { cost: 5 } })', 'function () { return { item: { cost: 5 } } }']) {
    const before = 'export const get = ' + implementation
    const after = before.replace('item: { cost: 5 }', 'cost: 5')
    expect(await compare(before, after)).toMatchObject({
      scope: 'return_shape',
      issues: [{ removed: 1, added: 1 }],
    })
  }
  const internal = 'const get = () => ({ item: { cost: 5 } }); export const price = 5'
  expect(await compare(internal, internal.replace('item: { cost: 5 }', 'cost: 5'))).toBeUndefined()
}, 10000)
