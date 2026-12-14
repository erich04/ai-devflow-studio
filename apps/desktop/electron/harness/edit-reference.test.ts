// @vitest-environment node
import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { codingHarnessFixture, codingToolReply as call } from '../native-coding-test-fixture'
import { editReference, expectedFileDigest } from './edit-reference'
import type { CodingToolReceipt } from '../native-coding-session'
import { codingDigest } from '../coding-candidate-workspace'

it('resolves only the actual read of this path and bytes, across multiple edits', async () => {
  let pass = 0
  const refs: string[] = []
  const path = 'states.txt',
    twin = 'states-old.txt'
  const fixture = await codingHarnessFixture(
    async (turn) => {
      const message = turn.messages.filter((m) => m.role === 'tool').at(-1)
      const ref = message?.content?.match(/"editRef"\s*:\s*"(r:[a-f0-9]{12})"/u)?.[1]
      if (ref) refs.push(ref)
      const patch = (id: string, file: string, expectedHash: string, before = 'old', after = 'new') =>
        call(id, 'apply_patch', { path: file, expectedHash, before, after })
      switch (pass++) {
        case 0:
          return call('read', 'read_file', { path })
        case 1:
          return patch('mismatch', twin, refs[0] ?? 'missing')
        case 2:
          return patch('replace', path, refs[0] ?? 'missing')
        case 3:
          return patch('stale', path, refs[0] ?? 'missing', 'new', 'stale')
        case 4:
          return call('again', 'read_ranges', { path, ranges: [{ startLine: 1, limit: 2 }] })
        case 5:
          return call('save', 'write_file', { path, expectedHash: refs[1] ?? 'missing', content: 'complete' })
        case 6:
          return call('check', 'read_file', { path })
        case 7:
          return call('twin', 'read_file', { path: twin })
        default:
          return call('stop', 'report_blocked', { reason: 'stop after verification' })
      }
    },
    'npm test',
    {},
    undefined,
    {
      userInstruction: 'Update states.txt. Check states-old.txt as well.',
      baselineFiles: { [path]: 'old', [twin]: 'old' },
    },
  )
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    const s = await fixture.store.getNativeCodingSession('native-coding')
    const item = (name: string) => s?.toolReceipts.find((t) => t.id === name)
    expect(refs.length).toBeGreaterThanOrEqual(2)
    expect(refs[0]).not.toBe(refs[1])
    expect(item('mismatch')?.result).toMatchObject({ error: expect.stringMatching(/hash mismatch/) })
    expect(item('replace')?.result).not.toHaveProperty('error')
    expect(item('stale')?.result).toMatchObject({ error: expect.stringMatching(/hash mismatch/) })
    expect(item('again')?.result).toMatchObject({ hash: codingDigest('new') })
    expect(item('save')?.result).not.toHaveProperty('error')
    expect(item('check')?.result).toMatchObject({ content: 'complete' })
    expect(item('twin')?.result).toMatchObject({ content: 'old' })
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 20000)

it('rejects stale or unverifiable receipt addresses without resolving by prefix or current bytes', () => {
  const path = 'value.ts',
    hash = codingDigest('/* value */'),
    input = { path }
  const scope = { id: 'native-a', objectiveVersion: 3 },
    editRef = editReference(scope, path, hash)
  const read: CodingToolReceipt = {
    id: 'read',
    name: 'read_file',
    effect: 'read',
    status: 'completed',
    objectiveVersion: 3,
    input,
    inputDigest: codingDigest(JSON.stringify(input)),
    result: { hash, path, editRef, content: '/* value */' },
  }
  const check = (patch: Partial<CodingToolReceipt>, ref = editRef, tool = 'apply_patch') =>
    expectedFileDigest({ ...scope, toolReceipts: [{ ...read, ...patch }] }, tool, path, ref)
  expect(check({})).toBe(hash)
  expect(check({ name: 'read_ranges' })).toBe(hash)
  expect(check({ status: 'unknown' })).toBe(editRef)
  expect(check({ objectiveVersion: 1 })).toBe(editRef)
  expect(check({ error: 'read failed' })).toBe(editRef)
  expect(check({ name: 'read_history' })).toBe(editRef)
  expect(check({ result: { hash: codingDigest('other'), path, editRef } })).toBe(editRef)
  expect(check({ result: { hash, path, editRef, denied: true } })).toBe(editRef)
  expect(check({ input: { path: 'dir/' + path } })).toBe(editRef)
  expect(expectedFileDigest({ ...scope, id: 'native-b', toolReceipts: [read] }, 'write_file', path, editRef)).toBe(
    editRef,
  )
  for (const tool of ['delete_file', 'rename_file', 'trace_impact']) expect(check({}, editRef, tool)).toBe(editRef)
  for (const literal of ['', hash, hash.slice(0, 12), editRef + '0']) expect(check({}, literal)).toBe(literal)
})
