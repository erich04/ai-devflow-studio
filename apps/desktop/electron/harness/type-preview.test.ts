// @vitest-environment node
import { rm } from 'node:fs/promises'
import { expect, it, vi } from 'vitest'
import { isolatedTypes } from './type-preview'
import { codingDigest } from '../coding-candidate-workspace'
import { codingHarnessFixture, codingToolReply as call } from '../native-coding-test-fixture'
import { developmentState } from './development'

const original = `export class Catalog {
  private items = new Map<string, { title: string }>()
  list() {
    return [...this.items.values()]
  }
}`
const broken = original.replace('this.items.values()]', 'this.items.values()].sort((a, b) => b.weight - a.weight)')
const corrected = broken.replace('b.weight - a.weight', 'a.title.localeCompare(b.title)')

it.runIf(process.platform === 'darwin')(
  'warns the next developer about a missing property without certifying a test or blocking a repair',
  async () => {
    const path = 'catalog.ts'
    const calls = [
      call('read', 'read_file', { path }),
      call('wrong', 'write_file', { path, content: broken, expectedHash: codingDigest(original) }),
      call('repaired', 'write_file', { path, content: corrected, expectedHash: codingDigest(broken) }),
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
        userInstruction: 'Sort the exported catalog by title.',
        baselineFiles: {
          [path]: original,
          'catalog.test.mjs': "import { Catalog } from './catalog.ts'\nnew Catalog().list()\n",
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
      expect(results[1]).toMatchObject({
        typePreview: {
          scope: 'isolated_strict',
          hash: codingDigest(broken),
          issues: [
            { code: 2339, line: 4, column: broken.split('\n')[3]!.indexOf('weight') + 1 },
            { code: 2339, line: 4, column: broken.split('\n')[3]!.lastIndexOf('weight') + 1 },
          ],
        },
      })
      const snapshot = structuredClone(session)
      snapshot.toolReceipts = snapshot.toolReceipts.slice(0, 2)
      const advice = developmentState(snapshot, 8)
      expect(advice.next).toBe('inspect_types')
      expect(advice.action).toContain('TS2339')
      expect(advice.action).toContain('catalog.ts:4:')
      expect(advice.action).not.toContain('weight')
      expect(advice).not.toHaveProperty('publicRun')
      expect(advice).not.toHaveProperty('failure')
      expect(messages[2]).toContain(advice.action)
      const receipt = snapshot.toolReceipts[1]!
      const preview = (receipt.result as { typePreview: { hash: string } }).typePreview
      preview.hash = '0'.repeat(64)
      expect(developmentState(snapshot, 8).next).not.toBe('inspect_types')
      preview.hash = codingDigest(broken)
      receipt.input.path = 'unrelated.ts'
      expect(developmentState(snapshot, 8).next).not.toBe('inspect_types')
      expect(results[2]).not.toHaveProperty('typePreview')
      expect(messages[3]).not.toContain(advice.action)
      expect(developmentState(session, 4).next).not.toBe('inspect_types')
    } finally {
      await f.store.close()
      await rm(f.root, { recursive: true, force: true })
    }
  },
  30000,
)

it('locates shape and indexed access faults while discarding messages, source text and type names', async () => {
  const preview = (source: string) =>
    isolatedTypes('inventory.ts', source, codingDigest(source), undefined, async () => {
      throw Error()
    })
  const shape = await preview('export const row: { units:number; privateMarker:string } = {units:1}')
  expect(shape?.issues).toMatchObject([{ code: 2741, line: 1 }])
  expect(JSON.stringify(shape)).not.toContain('privateMarker')
  const checked = await preview('export function first(rows:{units:number}[]){return rows[0].units}')
  expect(checked?.issues).toMatchObject([{ code: 2532, line: 1 }])
  expect(await preview('export const total = 1')).toBeUndefined()
}, 12000)

it('skips uncertain comparisons and never consults imports, declaration files, tests or large modules', async () => {
  const entry = { path: 'stock.ts', hash: codingDigest(broken), size: Buffer.byteLength(broken), mode: 0o644 }
  const next = broken + '\n'
  const load = vi.fn(async () => Buffer.from(broken))
  const inspect = (text: string, path = entry.path, signal?: AbortSignal) =>
    isolatedTypes(path, text, codingDigest(text), entry, load, signal)
  await inspect(broken)
  await inspect(next, entry.path, AbortSignal.abort())
  await inspect('import type { Item } from "./other"\n' + next)
  await inspect('/// <reference path="./extra.d.ts" />\n' + next)
  await inspect('/// <reference types="pkg" />\n' + next)
  await inspect(next + '// ' + '文'.repeat(15000))
  await inspect(next, 'stock.d.ts')
  await inspect(next, 'stock.test.ts')
  await inspect(next, 'stock.js')
  expect(load).not.toHaveBeenCalled()
  expect(await inspect(next)).toBeUndefined()
  expect(load).toHaveBeenCalledExactlyOnceWith(entry.hash)
  load.mockRejectedValueOnce(Error('missing'))
  expect(await inspect(next)).toBeUndefined()
  load.mockResolvedValueOnce(Buffer.from('export type Item ='))
  expect(await inspect(next)).toBeUndefined()
}, 10000)
