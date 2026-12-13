// @vitest-environment node
import { rm } from 'node:fs/promises'
import { expect, it, vi } from 'vitest'
import { codingDigest } from '../coding-candidate-workspace'
import { codingHarnessFixture, codingToolReply as call } from '../native-coding-test-fixture'

const propose = (id: string) => call(id, 'propose_changeset', { summary: 'Complete and tested' })
const write = (id: string, path: string, content: string, prior = '') =>
  call(id, 'write_file', { path, content, expectedHash: prior ? codingDigest(prior) : '' })

async function exercise(userInstruction: string, calls: ReturnType<typeof call>[], command?: string) {
  const inputs: string[] = []
  const fixture = await codingHarnessFixture(async request => {
    inputs.push(JSON.stringify(request.messages))
    return calls[inputs.length - 1] ?? call('stop', 'report_blocked', { reason: 'Unexpected additional turn' })
  }, command, {}, undefined, { userInstruction, mode: 'agent' })
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    const session = await fixture.store.getNativeCodingSession('native-coding')
    expect(session?.status, JSON.stringify(session?.toolReceipts.slice(-2))).toBe('review')
    expect(session?.revisions).toHaveLength(1)
    return { inputs, receipts: session!.toolReceipts, files: session!.revisions[0]!.target.files }
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true })
  }
}

it('keeps a malformed attempted submission inside repair until a new parseable revision is frozen', async () => {
  const broken = 'export function render() { return 2 }\n}'
  const fixed = 'export function render() { return 2 }\n'
  const { inputs, files } = await exercise('Add the renderer', [
    write('edit', 'render.js', broken), propose('wrong'),
    write('fix', 'render.js', fixed, broken), propose('right'),
  ])
  expect(inputs[2]).toContain('repair_syntax')
  expect(files).toContainEqual(expect.objectContaining({ path: 'render.js', hash: codingDigest(fixed) }))
})

it('detects omitted and vacuous requested tests without granting delivery authority to a plausible assertion', async () => {
  const weak = "import assert from 'node:assert/strict'; assert.ok([1].length >= 0)"
  const strong = "import assert from 'node:assert/strict'; import {value} from './value.ts'; assert.equal(value, 1)"
  const { inputs, files } = await exercise('Add a regression test for value', [
    propose('omitted'), write('weak', 'value.test.ts', weak), propose('empty'),
    write('better', 'value.test.ts', strong, weak), propose('review'),
  ])
  expect(inputs[1]).toContain('missing_regression')
  expect(inputs[3]).toContain('ineffective_regression')
  expect(files).toContainEqual(expect.objectContaining({ path: 'value.test.ts', hash: codingDigest(strong) }))
})

it('routes an actual failing public command back to a different implementation before accepting a proposal', async () => {
  const { inputs, files } = await exercise('Make double(2) equal 4', [
    write('initial', 'double.cjs', 'module.exports = x => x + 1'),
    call('run', 'run_test_plan', { waitMs: 8000 }),
    propose('bad-proposal'),
    write('correct', 'double.cjs', 'module.exports = x => x * 2', 'module.exports = x => x + 1'),
    call('rerun', 'run_test_plan', { waitMs: 8000 }), propose('fixed-proposal'),
  ], 'node -e "require(\'node:assert/strict\').equal(require(\'./double.cjs\')(2), 4)"')
  expect(inputs[2]).toContain('repair_behavior')
  expect(inputs[3]).toContain('failed_current_check')
  expect(files).toContainEqual(expect.objectContaining({ path: 'double.cjs', hash: codingDigest('module.exports = x => x * 2') }))
}, 20000)

it('requires a decision for opposite approved instructions and never exposes writes on this turn', async () => {
  const model = vi.fn(async () => call('clarify', 'request_user_input', { text: '是否保留草稿？' }))
  const fixture = await codingHarnessFixture(model, undefined, {}, undefined, {
    mode: 'agent', criteria: ['必须保留草稿。', '禁止保留草稿。'],
  })
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    const request = model.mock.calls[0] as unknown as [{ tools: {function:{name:string}}[]; messages: unknown[] }]
    expect(request[0].tools.map(item => item.function.name)).not.toContain('write_file')
    expect(JSON.stringify(request[0].messages)).toContain('incompatible')
    expect((await fixture.get()).snapshot.status).toBe('waiting_input')
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true })
  }
})

it('brings the entry point and an indirect test into the first source read, once per objective', async () => {
  const calls = [call('first', 'read_file', { path: 'value.ts' }), call('second', 'read_file', { path: 'show.ts' }), propose('done')]
  const fixture = await codingHarnessFixture(async () => calls.shift()!, undefined, {}, undefined, { mode: 'agent', baselineFiles: {
    'show.ts': "import {value} from './value'; export const show = () => value",
    'show.test.ts': "import {show} from './show'; if (!show()) throw Error('empty')",
  } })
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    const session = (await fixture.store.getNativeCodingSession('native-coding'))!
    expect(session.toolReceipts[0]?.result).toMatchObject({ impact: {
      importers: [{ path: 'show.ts' }, { path: 'show.test.ts', test: true }],
    } })
    expect(session.toolReceipts[1]?.result).not.toHaveProperty('impact')
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true })
  }
})

it('does not count relabelled production code, skipped, empty or mixed-in vacuous test cases as the requested regression', async () => {
  const onlyProduction = 'export const total = () => 3'
  const empty = "import test from 'node:test'; test('check', () => {})"
  const skipped = "import test from 'node:test'; test.skip('check', () => { throw Error() })"
  const mixed = "import assert from 'node:assert/strict'; import {total} from './total.ts'; assert.equal(total(), 3); assert.ok([1].length >= 0)"
  const good = "import assert from 'node:assert/strict'; import {total} from './total.ts'; assert.equal(total(), 3)"
  const result = await exercise('Add a test for total', [
    write('prod', 'total.ts', onlyProduction),
    call('relabel', 'propose_changeset', { summary: 'ok', regressionPaths: ['total.ts'] }),
    write('empty', 'total.test.ts', empty), propose('empty-test'),
    write('skip', 'total.test.ts', skipped, empty), propose('skip-test'),
    write('mixed', 'total.test.ts', mixed, skipped), propose('mixed-test'),
    write('good', 'total.test.ts', good, mixed), propose('final'),
  ])
  expect(result.files).toContainEqual(expect.objectContaining({ path: 'total.test.ts', hash: codingDigest(good) }))
}, 15000)
