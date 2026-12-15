// @vitest-environment node
import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { codingDigest } from '../coding-candidate-workspace'
import { codingHarnessFixture, codingToolReply as call } from '../native-coding-test-fixture'
import { developmentState } from './development'
import { failedCurrentCheck } from './public-checks'
import { codingShellPlan } from '../coding-dependency-preparation'
import type { CodingCommandReceipt } from '../coding-command-runner'
import { nodeImportEdit, nodeImportHint } from './node-import-repair'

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
  ["import data from '../src/box' with { type: 'json' }", ['src/box.ts', 'src/box.json']],
  ["export { default } from '../src/box' with { type: 'json' }", ['src/box.js']],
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

it.runIf(process.platform === 'darwin')(
  'shows an exact import edit only after seeing the sibling, before any test runs',
  async () => {
    const path = 'shape.test.mjs'
    const peerBody = 'export const size: number = 4\n'
    const original = "import { size } from './box'"
    const corrected = original.replace('./box', './box.ts')
    const source = "import assert from 'node:assert/strict'\n" + original + '\nassert.equal(size, 4)\n'
    const turns: string[] = []
    const actions = [
      call('unseen', 'write_file', { path: 'opaque.test.mjs', content: source, expectedHash: '' }),
      call('observe', 'read_file', { path: 'box.ts' }),
      call('create', 'write_file', { path, content: source, expectedHash: '' }),
    ]
    const harness = await codingHarnessFixture(
      async (request) => {
        turns.push(String(request.messages.at(-1)?.content))
        if (turns.length === 4) {
          const { expectedHash, importEdit } = JSON.parse(turns[3]!).nextPatch
          return call('patch', 'apply_patch', { path, expectedHash, ...importEdit })
        }
        return actions.shift() ?? call('stop', 'report_blocked', { reason: 'test finished' })
      },
      'node --test basic.test.mjs',
      {},
      undefined,
      {
        mode: 'agent',
        userInstruction: 'Add coverage for the public size export.',
        baselineFiles: {
          'box.ts': peerBody,
          'basic.test.mjs': "import './box.ts'\n",
        },
      },
    )
    try {
      await harness.authorize({ profile: 'os_sandbox', network: 'none', includeNewTests: true })
      await harness.executor.settled('coding')
      const session = (await harness.store.getNativeCodingSession('native-coding'))!
      const result = (id: string) => session.toolReceipts.find((r) => r.id === id)?.result
      expect(result('unseen')).toMatchObject({ nextPatch: { hash: codingDigest(source) } })
      expect(result('unseen')).not.toHaveProperty('nextPatch.importEdit')
      expect(turns[1]).not.toContain('importEdit')
      const edit = { before: "'./box'", after: "'./box.ts'" }
      expect(result('create')).toMatchObject({ nextPatch: { hash: codingDigest(source), importEdit: edit } })
      const snapshot = structuredClone(session)
      snapshot.toolReceipts = snapshot.toolReceipts.slice(0, 3)
      const hint = developmentState(snapshot, 6)
      expect(hint.next).toBe('repair_import')
      expect(hint.failure).toBeUndefined()
      const { nextPatch } = result('create') as { nextPatch: { expectedHash: string } }
      expect(hint.action).toContain(JSON.stringify({ path, expectedHash: nextPatch.expectedHash, ...edit }))
      expect(JSON.parse(turns[3]!).devflowRuntimeState.development.action).toBe(hint.action)
      expect(result('patch')).toMatchObject({
        nextPatch: { hash: codingDigest(source.replace(original, corrected)) },
      })
      expect(result('patch')).not.toHaveProperty('nextPatch.importEdit')
      expect(turns[4]).not.toContain('importEdit')
      const peer = { path: 'box.ts', hash: codingDigest(peerBody), size: Buffer.byteLength(peerBody), mode: 0o644 }
      const base = { files: [peer] }
      const propose = (input: string, files = [peer], readable: (name: string) => void = () => undefined) =>
        nodeImportEdit(snapshot, path, input, base, { files }, readable)
      expect(propose(source)).toEqual(edit)
      expect(propose(source, [{ ...peer, hash: '0'.repeat(64) }])).toBeUndefined()
      expect(nodeImportEdit(snapshot, path, source, { files: [] }, base, () => undefined)).toEqual(edit)
      expect(propose(source, [peer, { ...peer, path: 'box.js' }])).toBeUndefined()
      expect(
        propose(source, [peer], () => {
          throw Error('not readable')
        }),
      ).toBeUndefined()
      expect(propose(source + "export * from './missing'")).toBeUndefined()
      expect(propose(source + "const sample = './box'")).toBeUndefined()
      expect(propose(source.replace('./box', './\\u0062ox'))).toBeUndefined()
      expect(propose(source.replace('./box', '../box'))).toBeUndefined()
      expect(propose(source, [])).toBeUndefined()
      expect(propose(source, [{ ...peer, path: 'box' }, peer])).toBeUndefined()
      expect(developmentState(snapshot, 2).next).not.toBe('repair_import')
      const revoked = structuredClone(snapshot)
      delete revoked.binding!.includeNewTests
      expect(developmentState(revoked, 6).next).not.toBe('repair_import')
      snapshot.transcript = snapshot.transcript.filter(
        (message) => message.role !== 'tool' || message.tool_call_id !== 'create',
      )
      expect(developmentState(snapshot, 6).next).not.toBe('repair_import')
    } finally {
      await harness.store.close()
      await rm(harness.root, { recursive: true, force: true })
    }
  },
  15000,
)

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
