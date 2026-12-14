// @vitest-environment node
import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { codingHarnessFixture, codingToolReply as call } from '../native-coding-test-fixture'
import { editReference, expectedFileDigest, patchReference, retryEditReference } from './edit-reference'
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
  const retry = (history: CodingToolReceipt[], current?: string | null, tool = 'apply_patch') =>
    retryEditReference({ ...scope, toolReceipts: history }, tool, { path }, current)
  expect(retry([read])).toBe(editRef)
  expect(retry([read], hash, 'write_file')).toBe(editRef)
  expect(retry([read], null)).toBeUndefined()
  expect(retry([read], codingDigest('other'))).toBeUndefined()
  expect(retry([read], hash, 'delete_file')).toBeUndefined()
  expect(retry([read], hash, 'rename_file')).toBeUndefined()
  expect(retry([read, { ...read, id: 'new', status: 'unknown' }])).toBeUndefined()
  expect(
    retry([read, { ...read, id: 'new', result: { ...(read.result as object), denied: true } }]),
  ).toBeUndefined()
  expect(retry([{ ...read, objectiveVersion: 2 }])).toBeUndefined()
  expect(retry([{ ...read, input: { path: 'twin.ts' } }])).toBeUndefined()
  const write: CodingToolReceipt = { ...read, id: 'later', name: 'write_file', effect: 'write' }
  expect(retry([read, write])).toBeUndefined()
  expect(retry([read, write], hash)).toBe(editRef)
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

it.each(['overlong', 'wrong-digest'] as const)(
  'recovers from a %s expectedHash through a new explicit edit without guessing bytes',
  async (kind) => {
    const path = 'cart.mjs',
      initial = 'export const total = values => values[0]\n'
    const fixed = 'export const total = values => values.reduce((sum, value) => sum + value, 0)\n'
    let turn = 0,
      feedback = '',
      ref = ''
    const fixture = await codingHarnessFixture(
      async (request) => {
        const message = request.messages.filter((m) => m.role === 'tool').at(-1)
        const patch = (id: string, expectedHash: string) =>
          call(id, 'apply_patch', { path, expectedHash, before: initial, after: fixed })
        switch (turn++) {
          case 0:
            return call('read', 'read_file', { path })
          case 1: {
            const view = JSON.parse(message!.content)
            ref = view.editRef
            const hash = String(view.hash)
            return patch(
              'rejected',
              kind === 'overlong' ? hash.slice(0, 48) + 'cad' + hash.slice(48) : '0'.repeat(64),
            )
          }
          case 2: {
            feedback = message!.content
            const suggested = feedback.match(/r:[a-f0-9]{12}/u)?.[0]
            if (suggested) return patch('resubmit', suggested)
            return call('no-help', 'report_blocked', { reason: 'Host gave no edit reference' })
          }
          default:
            return call('done', 'report_blocked', { reason: 'Completed recovery check' })
        }
      },
      'npm test',
      {},
      undefined,
      { userInstruction: 'Edit cart.mjs to total every item.', baselineFiles: { [path]: initial } },
    )
    try {
      await fixture.authorize()
      await fixture.executor.settled('coding')
      const s = (await fixture.store.getNativeCodingSession('native-coding'))!
      expect(ref).toMatch(/^r:[a-f0-9]{12}$/u)
      expect(feedback).toContain(ref)
      expect(feedback).toContain('expectedHash')
      if (kind === 'overlong') expect(s.toolReceipts.some((a) => a.id === 'rejected')).toBe(false)
      else
        expect(s.toolReceipts.find((a) => a.id === 'rejected')?.result).toMatchObject({
          error: expect.stringMatching(/hash mismatch/),
        })
      expect(s.toolReceipts.find((a) => a.id === 'resubmit')?.result).toMatchObject({ changedPaths: [path] })
      expect(s.invalidToolBatches).toBeUndefined()
    } finally {
      await fixture.executor.shutdown()
      await fixture.store.close()
      await rm(fixture.root, { recursive: true, force: true, maxRetries: 3 })
    }
  },
  20000,
)


it('chains exact replacements through the confirmed write, refusing stale and cross-file references', async () => {
  const path = 'order.txt',
    other = 'other.txt'
  const patch = (id: string, path: string, before: string, after: string, expectedHash: string) =>
    call(id, 'apply_patch', { path, before, after, expectedHash })
  let i = 0,
    first = '',
    second = ''
  const fixture = await codingHarnessFixture(
    async (turn) => {
      const output = turn.messages.filter((m) => m.role === 'tool').at(-1)
      const next = output?.content ? JSON.parse(output.content).nextPatch?.expectedHash : undefined
      switch (i++) {
        case 0:
          return patch('one', path, 'old', 'new', codingDigest('old'))
        case 1:
          first = next ?? 'missing'
          return patch('other', other, 'new', 'bad', first)
        case 2:
          return patch('two', path, 'new', 'fixed', first)
        case 3:
          second = next ?? 'missing'
          return patch('stale', path, 'fixed', 'bad', first)
        case 4:
          return patch('noop', path, 'fixed', 'fixed', second)
        case 5:
          return call('overwrite', 'write_file', { path, content: 'bad', expectedHash: second })
        case 6:
          return call('check', 'read_file', { path })
        case 7:
          return call('twin', 'read_file', { path: other })
        default:
          return call('stop', 'report_blocked', { reason: 'End of the patch sequence.' })
      }
    },
    'npm test',
    {},
    undefined,
    {
      userInstruction: 'Edit order.txt, checking other.txt.',
      mode: 'agent',
      baselineFiles: { [path]: 'old', [other]: 'new' },
    },
  )
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    const session = await fixture.store.getNativeCodingSession('native-coding')
    const result = (id: string) => session?.toolReceipts.find((r) => r.id === id)?.result
    expect(first).toMatch(/^p:[0-9a-f]{12}$/u)
    expect(second).toMatch(/^p:[0-9a-f]{12}$/u)
    expect(first).not.toBe(second)
    expect(result('two')).toMatchObject({
      changedPaths: [path],
      nextPatch: { hash: codingDigest('fixed'), expectedHash: second },
    })
    expect(result('stale')).toMatchObject({ error: expect.stringContaining('expectedHash="' + second + '"') })
    expect(result('noop')).toMatchObject({ changedPaths: [] })
    expect(result('noop')).not.toHaveProperty('nextPatch')
    for (const id of ['other', 'overwrite'])
      expect(result(id)).toMatchObject({ error: expect.stringContaining('hash mismatch') })
    expect(result('check')).toMatchObject({ content: 'fixed' })
    expect(result('twin')).toMatchObject({ content: 'new' })
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 20000)


it('does not bind new patch references to commands, a different objective, or unconfirmed effects', () => {
  const path = 'config.ts',
    scope = { id: 'a', objectiveVersion: 2 },
    hash = codingDigest('first\n')
  const ref = patchReference(scope, path, hash)
  const result = { changedPaths: [path], nextPatch: { hash, expectedHash: ref } }
  const input = { path }
  const write: CodingToolReceipt = {
    id: 'patch',
    name: 'apply_patch',
    effect: 'write',
    status: 'completed',
    objectiveVersion: 2,
    input,
    inputDigest: codingDigest(JSON.stringify(input)),
    result,
  }
  const state = { ...scope, toolReceipts: [write] }
  expect(expectedFileDigest(state, 'apply_patch', path, ref)).toBe(hash)
  expect(expectedFileDigest({ ...state, id: 'b' }, 'apply_patch', path, ref)).toBe(ref)
  expect(expectedFileDigest({ ...state, objectiveVersion: 3 }, 'apply_patch', path, ref)).toBe(ref)
  expect(retryEditReference(state, 'apply_patch', input, hash)).toBe(ref)
  expect(retryEditReference(state, 'apply_patch', input)).toBeUndefined()
  expect(retryEditReference(state, 'apply_patch', input, codingDigest('other'))).toBeUndefined()
  for (const tool of ['write_file', 'delete_file', 'rename_file'])
    expect(expectedFileDigest(state, tool, path, ref)).toBe(ref)
  const invalid: Partial<CodingToolReceipt>[] = [
    { name: 'run_command' },
    { name: 'rename_file' },
    { objectiveVersion: 1 },
    { effect: 'read' },
    { status: 'unknown' },
    { error: 'stopped' },
    { input: { path: 'other.ts' } },
    { input: { path, encoding: 'base64' } },
    ...[
      { changedPaths: [] },
      { changedPaths: [path, 'other.ts'] },
      { changedPaths: ['other.ts'] },
      { denied: true },
      { error: 'aborted' },
      { executed: false },
      { nextPatch: { hash: codingDigest('other'), expectedHash: ref } },
    ].map((patch) => ({ result: { ...result, ...patch } })),
  ]
  for (const patch of invalid) {
    const session = { ...scope, toolReceipts: [{ ...write, ...patch }] }
    expect(expectedFileDigest(session, 'apply_patch', path, ref)).toBe(ref)
    expect(retryEditReference(session, 'apply_patch', input, hash)).toBeUndefined()
  }
})
