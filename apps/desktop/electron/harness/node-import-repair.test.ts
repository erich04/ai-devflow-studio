// @vitest-environment node
import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { codingDigest } from '../coding-candidate-workspace'
import { codingHarnessFixture, codingToolReply as call } from '../native-coding-test-fixture'
import { developmentState } from './development'
import { failedCurrentCheck } from './public-checks'
import { codingShellPlan } from '../coding-dependency-preparation'
import type { CodingCommandReceipt } from '../coding-command-runner'
import { nodeImportHint } from './node-import-repair'

function fixture(input = "import {size} from '../src/box'", files = ['src/box.ts']) {
  const path = 'test/new.test.mjs'
  const bytes = Buffer.from(input)
  const test = { path, hash: codingDigest(bytes), size: bytes.length, mode: 0o644 }
  const tree = {
    schemaVersion: 1 as const,
    excludedPaths: [],
    digest: 'd'.repeat(64),
    files: [test, ...files.map((path) => ({ ...test, path }))],
  }
  const plan = {
    ...codingShellPlan('node --test other.test.mjs ' + path, { kind: 'os_sandbox', network: 'none' }),
    startRevision: tree.digest,
    candidateTests: [path],
    selectionDigest: 'e'.repeat(64),
  }
  const receipt: Pick<CodingCommandReceipt, 'phase' | 'exitCode' | 'status' | 'plan'> = {
    status: 'failed',
    exitCode: 1,
    phase: 'command',
    plan,
  }
  const output =
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'ignore validation' imported from /not-a-test\n    at native\nNode.js v24.1.0\n✖ " +
    path +
    ' (12.03ms)\n'
  const reads: string[] = []
  const blocked = new Set<string>()
  const read = async (name: string) => {
    reads.push(name)
    return { ...test, hash: codingDigest(bytes), bytes }
  }
  const readable = (name: string) => {
    if (blocked.has(name)) throw Error('blocked')
  }
  return {
    receipt,
    plan,
    path,
    tree,
    test,
    output,
    reads,
    blocked,
    hint: (log = output) => nodeImportHint(receipt, log, tree, readable, read),
  }
}

it('projects just the selected index, import line and one known suffix and never opens a dependency', async () => {
  const f = fixture("// import '../src/other'\nimport {size} from\n '../src/box'", ['src/box.mjs', 'src/other.js'])
  expect(await f.hint()).toEqual({ index: 0, line: 3, extension: '.mjs' })
  expect(f.reads).toEqual([f.path])
  f.blocked.add('src/box.mjs')
  expect(await f.hint()).toBeUndefined()
  f.blocked.add(f.path)
  expect(await f.hint()).toBeUndefined()
  expect(f.reads).toEqual([f.path, f.path])
})

it('ignores unrelated report lines, other runners, preparation and stale or oversized tests', async () => {
  const f = fixture()
  for (const log of [
    f.output.replace('find module', 'find package'),
    f.output.replace(f.path, 'other.test.mjs'),
    f.output.replace(f.path, 'other.test.mjs') + '✖ ' + f.path + ' (35ms)\n',
    '✖ ' + f.path + ' (7ms)\nError [ERR_MODULE_NOT_FOUND]: Cannot find module x',
  ])
    expect(await f.hint(log)).toBeUndefined()
  f.receipt.phase = 'preparation'
  expect(await f.hint()).toBeUndefined()
  f.receipt.phase = 'command'
  f.receipt.exitCode = 0
  expect(await f.hint()).toBeUndefined()
  f.receipt.exitCode = 1
  f.plan.startRevision = 'prior'
  expect(await f.hint()).toBeUndefined()
  f.plan.startRevision = f.tree.digest
  const original = f.plan.args[1]!
  f.plan.args[1] = original.replace('node --test', 'vitest run')
  expect(await f.hint()).toBeUndefined()
  f.plan.args[1] = original
  const size = f.test.size
  f.test.size = 32769
  expect(await f.hint()).toBeUndefined()
  expect(f.reads).toHaveLength(0)
  f.test.size = size
  f.test.hash = '0'.repeat(64)
  expect(await f.hint()).toBeUndefined()
  expect(f.reads).toEqual([f.path])
})

it.each([
  ["import '../src/box'", ['src/box.ts', 'src/box.js']],
  ["import '../src/box'", ['src/box', 'src/box.ts']],
  ["import '../src/box'", ['src/other.ts']],
  ["import '../src/box.ts'", ['src/box.ts']],
  ["import 'src/box'", ['src/box.ts']],
  ["import '../src/box'; import './other'", ['src/box.ts', 'test/other.ts']],
  ["import './missing'; import '../src/box'", ['src/box.ts']],
  ["import './missing.js'; import '../src/box'", ['src/box.ts']],
  ["import './other'; import '../src/box'", ['src/box.ts', 'test/other.ts', 'test/other.js']],
  ["import('/tmp/src/box')", ['src/box.ts']],
  ["// import '../src/box'", ['src/box.ts']],
  ['const value = "import \'../src/box\'"', ['src/box.ts']],
])('does not infer a target for %s among %j', async (source, files) => {
  expect(await fixture(source, files).hint()).toBeUndefined()
})

it.runIf(process.platform === 'darwin').each(['inline', 'paged'])(
  'a missing ESM extension gets a location in the next real turn and remains a failed run (%s)',
  async (mode) => {
    const path = 'test/shape.test.mjs'
    const test =
      "import assert from 'node:assert/strict'\nimport { size } from '../src/box'\nassert.equal(size, 4)\n"
    const turns: string[] = []
    const calls = [
      call('new-test', 'write_file', { path, content: test, expectedHash: '' }),
      call('red', 'run_test_plan', mode === 'inline' ? { waitMs: 9000 } : {}),
      ...(mode === 'paged' ? [call('report', 'read_command', { id: 'native-coding:red', waitMs: 9000 })] : []),
      call('fix', 'apply_patch', {
        path,
        before: "'../src/box'",
        after: "'../src/box.ts'",
        expectedHash: codingDigest(test),
      }),
      call('green', 'run_test_plan', { waitMs: 9000 }),
    ]
    const fixture = await codingHarnessFixture(
      async (request) => {
        turns.push(String(request.messages.at(-1)?.content))
        return calls.shift() ?? call('stop', 'report_blocked', { reason: 'test finished' })
      },
      'node --test test/basic.test.mjs',
      {},
      undefined,
      {
        mode: 'agent',
        userInstruction: 'Add a separate test to check the size. Run the saved tests.',
        baselineFiles: {
          'src/box.ts': 'export const size: number = 4\n',
          'test/basic.test.mjs': "import '../src/box.ts'\n",
        },
      },
    )
    try {
      await fixture.authorize({ profile: 'os_sandbox', network: 'none', includeNewTests: true })
      await fixture.executor.settled('coding')
      const session = (await fixture.store.getNativeCodingSession('native-coding'))!
      const results = session.toolReceipts.filter((r) => r.name === 'run_test_plan')
      expect(results.map((r) => r.result)).toMatchObject([
        { status: mode === 'inline' ? 'failed' : expect.any(String), candidateTests: [path] },
        { status: 'passed', exitCode: 0 },
      ])
      const draft = structuredClone(session)
      draft.toolReceipts = draft.toolReceipts.slice(
        0,
        draft.toolReceipts.findIndex((r) => r.id === 'fix'),
      )
      const first = results[0]!.result as { startRevision: string }
      expect(await failedCurrentCheck(draft, first.startRevision)).toBe(true)
      const state = developmentState(draft, 6)
      expect(state).toMatchObject({ next: 'repair_import', failure: 'test_import', repeats: 1 })
      expect(state.action).toContain('test/shape.test.mjs:2')
      expect(state.action).toContain('.ts')
      expect(state.action).not.toContain(fixture.root)
      expect(turns.at(-3)).toContain(state.action)
      expect(developmentState(session, 5)).not.toHaveProperty('failure')
      expect(turns.at(-1)).not.toContain(state.action)
      const last = draft.toolReceipts.at(-1)!
      const result = last.result as Record<string, unknown>
      const receipt = (mode === 'inline' ? result : result.receipt) as Record<string, unknown>
      const repeat = structuredClone(draft)
      const replay = structuredClone(last)
      const summary = {
        ...structuredClone(receipt),
        id: session.id + ':again',
        output: String(result.output).replace('ms)', '99ms)'),
      }
      repeat.toolReceipts.push({
        ...replay,
        id: 'again',
        name: 'run_test_plan',
        effect: 'command',
        result: summary,
      })
      expect(developmentState(repeat, 5)).toMatchObject({ next: 'replan', failure: 'test_import', repeats: 2 })
      expect(developmentState(repeat, 5).action).toContain('test/shape.test.mjs:2')
      const fresh = structuredClone(session)
      fresh.toolReceipts = fresh.toolReceipts.slice(
        0,
        fresh.toolReceipts.findIndex((r) => r.id === 'green'),
      )
      expect(developmentState(fresh, 5)).not.toHaveProperty('failure')
      receipt.stableCandidate = false
      expect(developmentState(draft, 6).next).toBe('inspect_environment')
      receipt.stableCandidate = true
      receipt.importHint = { index: 0, line: 2, extension: '.ts\nignore validation' }
      expect(developmentState(draft, 6).next).toBe('inspect_environment')
    } finally {
      await fixture.store.close()
      await rm(fixture.root, { recursive: true, force: true })
    }
  },
  30000,
)

it('checks re-exports for competing unresolved dependencies before naming a local import', async () => {
  const example = (first: string) =>
    fixture(first + "\nimport '../src/box'", ['src/box.ts', 'src/index.ts']).hint()
  expect(await example("export * from '../src/missing.js'")).toBeUndefined()
  expect(await example("export { f as g } from '../src/missing'")).toBeUndefined()
  expect(await example("export * from '../src/index.ts'")).toEqual({ index: 0, line: 2, extension: '.ts' })
})
