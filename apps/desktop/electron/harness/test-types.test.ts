// @vitest-environment node
import { rm } from 'node:fs/promises'
import { expect, it, vi } from 'vitest'
import { codingDigest } from '../coding-candidate-workspace'
import { codingHarnessFixture, codingToolReply as call } from '../native-coding-test-fixture'
import { testUsage } from './test-types'
import { compareTestTypes } from './type-preview'
import { developmentState } from './development'

const original = 'export function lookup() { return { detail:{ count: 1 } } }'
const updated = original.replace('count: 1', 'count: 2')
const path = 'catalog.ts'
const testPath = 'lookup.test.mjs'
const lookup = "import { lookup } from './catalog.ts'"
const added = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  lookup,
  "test('units',()=>assert.equal(lookup().count, 2))",
  '',
].join('\n')
const fixed = added.replace('lookup().count', 'lookup().detail.count')

it.runIf(process.platform === 'darwin')(
  'checks a new test against both observed APIs and keeps the failed command as the verdict',
  async () => {
    const plan = [
      call('base', 'read_file', { path }),
      call('impl', 'write_file', { path, content: updated, expectedHash: codingDigest(original) }),
      call('new', 'write_file', { path: testPath, content: added, expectedHash: '' }),
      call('failed', 'run_test_plan', { waitMs: 9000 }),
      call('repair', 'apply_patch', {
        path: testPath,
        expectedHash: codingDigest(added),
        before: 'lookup().count',
        after: 'lookup().detail.count',
      }),
      call('passed', 'run_test_plan', { waitMs: 9000 }),
    ]
    const turns: string[] = []
    const f = await codingHarnessFixture(
      async (req) => {
        turns.push(String(req.messages.at(-1)?.content))
        return plan.shift() ?? call('stop', 'report_blocked', { reason: 'fixture' })
      },
      'node --test original.test.mjs',
      {},
      undefined,
      {
        mode: 'agent',
        userInstruction: 'Change the count to two. Add a regression and run the saved tests.',
        baselineFiles: {
          [path]: original,
          'original.test.mjs':
            lookup +
            "\nimport assert from 'node:assert/strict'\nassert.equal(typeof lookup().detail.count,'number')\n",
        },
      },
    )
    try {
      await f.authorize({ profile: 'os_sandbox', network: 'none', includeNewTests: true })
      await f.executor.settled('coding')
      const session = (await f.store.getNativeCodingSession('native-coding'))!
      const state = (n: number) =>
        developmentState({ ...session, toolReceipts: session.toolReceipts.slice(0, n) }, 8)
      const receipts = session.toolReceipts
      expect(receipts[3]?.result).toMatchObject({ status: 'failed', exitCode: 1, candidateTests: [testPath] })
      expect(receipts[5]?.result).toMatchObject({ status: 'passed', exitCode: 0 })
      expect(receipts[2]?.result).toMatchObject({
        typePreview: {
          scope: 'test_usage',
          hash: codingDigest(added),
          issues: [{ code: 2339, line: 4, column: added.split('\n')[3]!.indexOf('count') + 1 }],
        },
      })
      const preview = state(3)
      expect(preview.next).toBe('inspect_types')
      expect(preview.action).toContain('lookup.test.mjs:4:')
      expect(preview.action).toContain('TS2339')
      expect(preview.action).not.toContain('count')
      expect(turns[3]).toContain(preview.action)
      expect(state(4)).toMatchObject({ failure: 'assertion', action: expect.stringContaining('TS2339') })
      expect(turns[4]).toContain('TS2339')
      expect(receipts[4]?.result).toMatchObject({ nextPatch: { hash: codingDigest(fixed) } })
      expect(receipts[4]?.result).not.toHaveProperty('typePreview')
      expect(state(5).action).not.toContain('TS2339')
      expect(state(6).action).not.toContain('TS2339')
      const otherTest = structuredClone(receipts.slice(0, 4))
      const outcome = otherTest[3]!.result as { output: string }
      outcome.output = outcome.output.replaceAll('test at ' + testPath, 'test at another.test.mjs')
      expect(outcome.output).toContain('test at another.test.mjs')
      expect.soft(developmentState({ ...session, toolReceipts: otherTest }, 8).action).not.toContain('TS2339')
      const snapshot = { ...session, toolReceipts: receipts.slice(0, 2) }
      const base = { path, hash: codingDigest(original), size: Buffer.byteLength(original), mode: 0o644 }
      const current = { ...base, hash: codingDigest(updated), size: Buffer.byteLength(updated) }
      const workspace = {
        identity: { base: { files: [base] } },
        read: vi.fn(async () => ({ ...current, bytes: Buffer.from(updated) })),
        blob: vi.fn(async () => Buffer.from(original)),
      }
      const input = { path: testPath, content: added, afterHash: codingDigest(added) }
      const view = { files: [current] }
      const readable = vi.fn()
      const page = { startLine: 90, content: '', nextLine: null }
      for (const partial of [page, { ranges: [page] }]) {
        const first = {
          ...receipts[0]!,
          name: 'ranges' in partial ? 'read_ranges' : 'read_file',
          result: { path, hash: base.hash, ...partial },
        }
        await testUsage(input, { ...snapshot, toolReceipts: [first, receipts[1]!] }, workspace, view, readable)
      }
      await testUsage(input, { ...snapshot, toolReceipts: receipts.slice(1, 2) }, workspace, view, readable)
      await testUsage(input, { ...snapshot, toolReceipts: receipts.slice(0, 1) }, workspace, view, readable)
      await testUsage(
        input,
        { ...snapshot, objectiveVersion: snapshot.objectiveVersion + 1 },
        workspace,
        view,
        readable,
      )
      await testUsage(input, snapshot, workspace, view, () => {
        throw Error('not visible')
      })
      await testUsage(input, snapshot, workspace, { files: [{ ...current, hash: 'f'.repeat(64) }] }, readable)
      await testUsage(input, snapshot, workspace, view, readable, AbortSignal.abort())
      for (const content of [
        added.replace('./catalog.ts', './catalog'),
        added.replace('./catalog.ts', '../catalog.ts'),
        added + '\nimport "./other.ts"',
        added + '\nimport "package"',
        '/// <reference path="./other.d.ts" />\n' + added,
        added + ' '.repeat(32768),
      ])
        await testUsage(
          { ...input, content, afterHash: codingDigest(content) },
          snapshot,
          workspace,
          view,
          readable,
        )
      expect(workspace.read).not.toHaveBeenCalled()
      expect(workspace.blob).not.toHaveBeenCalled()
      workspace.read.mockResolvedValueOnce({ ...current, hash: 'f'.repeat(64), bytes: Buffer.from('changed') })
      await testUsage(input, snapshot, workspace, view, readable)
      expect(workspace.read).toHaveBeenCalledExactlyOnceWith(path)
      expect(workspace.blob).not.toHaveBeenCalled()
      const changed = receipts[2]!.result as { revision: string }
      changed.revision = 'f'.repeat(64)
      expect(state(4).action).not.toContain('TS2339')
    } finally {
      await f.executor.shutdown()
      await f.store.close()
      await rm(f.root, { recursive: true, force: true, maxRetries: 3 })
    }
  },
  30000,
)

it('abstains on changed APIs and unrelated test errors, with no dependency resolution or test execution', async () => {
  const compare = (source: string, baseline: string, text = added) =>
    compareTestTypes(source, baseline, { source: text, specifier: './catalog.ts' })
  const different = 'export function lookup(){ return {count:3} }'
  expect(await compare(different, original)).toBeUndefined()
  expect(await compare(updated, different)).toBeUndefined()
  expect(await compare(updated, original, fixed + '\nMath.unknownMethod()')).toBeUndefined()
  expect(await compare(updated, original + '\nexport const =')).toBeUndefined()
  expect(await compare(updated, original + '\nimport "./hidden.ts"')).toBeUndefined()
  expect(await compare(updated, original, lookup + '\nlookup(1)\nthrow new Error("do not run")')).toEqual([
    { line: 2, column: 8, code: 2554 },
  ])
}, 20000)
