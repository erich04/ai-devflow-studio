// @vitest-environment node
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { canRetryWrite, resolveRetryWrite, retryContentHint } from './rejected-write'
import type { NativeCodingSession } from '../native-coding-session'
import { expect, it } from 'vitest'
import { codingHarnessFixture, codingToolReply as call } from '../native-coding-test-fixture'
import { codingDigest } from '../coding-candidate-workspace'

it('offers the rejected text for one explicit new call, keeping the normal schema and checking current bytes', async () => {
  const path = 'src/clock.test.mjs'
  const broken = 'export const rows = [1, 2\n'
  const fixed = 'export const rows = [1, 2]\n'
  const menus: unknown[] = []
  const errors: string[] = []
  let after: unknown
  let pending: NativeCodingSession | undefined
  let pass = 0
  let read = '',
    contentRef = ''
  const fixture = await codingHarnessFixture(
    async (turn) => {
      const last = turn.messages.filter((message) => message.role === 'tool').at(-1)
      const reply = last?.content ? JSON.parse(last.content) : {}
      const write = turn.tools.find((t) => t.function.name === 'retry_last_write')
      menus.push(write?.function.parameters)
      const attempt = (id: string, content: string) => call(id, 'write_file', { path, content, expectedHash: '' })
      switch (pass++) {
        case 0:
          return attempt('create', broken)
        case 1:
          return call('observe', 'read_file', { path })
        case 2:
          read = reply.editRef
          return attempt('rejected', fixed)
        case 3:
          pending = (await fixture.store.getNativeCodingSession('native-coding')) ?? undefined
          errors.push(reply.error)
          contentRef = reply.error?.match(/contentRef="(w:[a-f0-9]{16})"/u)?.[1] ?? 'missing'
          return call('retry', 'retry_last_write', { path, expectedHash: read, contentRef })
        case 4:
          after = reply.devflowRuntimeState?.development
          return call('check', 'read_file', { path })
        case 5:
          return call('expired', 'retry_last_write', { path, expectedHash: reply.editRef, contentRef })
        case 6:
          return call('last', 'read_file', { path })
        default:
          return call('blocked', 'report_blocked', { reason: 'end of fixture' })
      }
    },
    'npm test',
    {},
    undefined,
    {
      userInstruction: 'Add a test file for clock and repair any parser error.',
      baselineFiles: { 'src/clock.js': 'export const clock=1\n' },
    },
  )
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    const current = await fixture.store.getNativeCodingSession('native-coding')
    const row = (id: string) => current?.toolReceipts.find((r) => r.id === id)
    expect(errors[0]).toContain('No edit was applied')
    expect(errors[0]).not.toContain('export const')
    expect(contentRef).toMatch(/^w:[a-f0-9]{16}$/)
    expect(read).toMatch(/^r:[a-f0-9]{12}$/)
    expect(row('create')?.result).toMatchObject({ sourceDiagnostics: [{ status: 'syntax_error' }] })
    expect(row('rejected')?.result).toEqual({ error: errors[0] })
    expect(row('retry')?.input).toEqual({ path, contentRef, expectedHash: read })
    expect(row('retry')?.result).toMatchObject({
      changedPaths: [path],
      sourceDiagnostics: [{ hash: codingDigest(fixed), status: 'no_syntax_errors' }],
    })
    expect(row('check')?.result).toMatchObject({ content: fixed })
    expect(row('expired')).toBeUndefined()
    expect(row('last')?.result).toMatchObject({ content: fixed })
    expect(after).toMatchObject({ next: 'verify' })
    expect(after).not.toHaveProperty('syntax')
    expect(menus[0]).toBeUndefined()
    expect(menus[3]).toMatchObject({
      required: ['path', 'expectedHash', 'contentRef'],
      properties: { contentRef: { type: 'string', maxLength: 18 } },
    })
    expect(menus.flatMap((menu, index) => (menu ? [index] : []))).toEqual([3])
    expect(canRetryWrite(pending!)).toBe(true)
    const binary = structuredClone(pending!)
    const rejected = binary.toolReceipts.at(-1)!
    rejected.status = 'started'
    delete rejected.result
    expect(retryContentHint(binary, rejected.id, codingDigest(broken), read)).toBe(contentRef)
    rejected.input.content = 'first\0second'
    rejected.inputDigest = codingDigest(JSON.stringify(rejected.input))
    expect(retryContentHint(binary, rejected.id, codingDigest(broken), read)).toBeUndefined()
    const replayInput = row('retry')!.input
    const checkpoint = structuredClone(pending!)
    const assistant = current!.transcript.find((m) => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'retry')!
    checkpoint.transcript.push(assistant)
    checkpoint.toolReceipts.push({ ...row('retry')!, status: 'started' })
    expect(resolveRetryWrite(checkpoint, 'retry', replayInput).content).toBe(fixed)
    for (const change of [
      { path: 'copy.test.mjs' },
      { expectedHash: '' },
      { contentRef: contentRef + 'x' },
      { content: 'injected' },
      { mode: 493 },
      { encoding: 'base64' },
    ]) {
      const changed = structuredClone(checkpoint)
      const input = { ...replayInput, ...change }
      Object.assign(changed.toolReceipts.at(-1)!, { input, inputDigest: codingDigest(JSON.stringify(input)) })
      const currentTurn = changed.transcript.at(-1)!
      if (currentTurn.role !== 'assistant') throw new Error('missing assistant request')
      currentTurn.tool_calls![0]!.function.arguments = JSON.stringify(input)
      expect(() => resolveRetryWrite(changed, 'retry', input)).toThrow('no matching rejected write')
    }
    for (const args of ['not-json', JSON.stringify({ ...replayInput, path: 'elsewhere' })]) {
      const modified = structuredClone(checkpoint)
      const currentTurn = modified.transcript.at(-1)!
      if (currentTurn.role !== 'assistant') throw new Error('missing assistant request')
      currentTurn.tool_calls![0]!.function.arguments = args
      expect(() => resolveRetryWrite(modified, 'retry', replayInput)).toThrow('no matching rejected write')
    }
    expect(canRetryWrite({ ...pending!, objectiveVersion: pending!.objectiveVersion + 1 })).toBe(false)
    expect(canRetryWrite({ ...pending!, id: 'another' })).toBe(false)
    expect(canRetryWrite({ ...pending!, toolReceipts: pending!.toolReceipts.slice(1) })).toBe(false)
    const changed = structuredClone(pending!)
    changed.toolReceipts.at(-1)!.input.content = 'different bytes'
    expect(canRetryWrite(changed)).toBe(false)
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 20000)

it.each(['changed', 'removed'] as const)(
  'does not retry onto a file that was %s after rejection',
  async (action) => {
    const path = 'snapshot.ts',
      other = 'export const value = 3\n'
    let turn = 0,
      expectedHash = '',
      local = '',
      offered = false
    const fixture = await codingHarnessFixture(
      async (request) => {
        const reply = JSON.parse(request.messages.filter((m) => m.role === 'tool').at(-1)?.content ?? '{}')
        switch (turn++) {
          case 0:
            return call('first', 'write_file', { path, content: 'export const value = 1\n', expectedHash: '' })
          case 1:
            return call('read', 'read_file', { path })
          case 2:
            expectedHash = reply.editRef
            return call('second', 'write_file', { path, content: 'export const value = 2\n', expectedHash: '' })
          case 3: {
            offered = request.tools.some((t) => t.function.name === 'retry_last_write')
            const current = await fixture.store.getNativeCodingSession('native-coding')
            local = join(current!.binding!.workspaceRoot, 'candidate', path)
            if (action === 'changed') await writeFile(local, other)
            else await rm(local)
            const contentRef = reply.error.match(/contentRef="(w:[a-f0-9]{16})"/u)?.[1]
            return call('retry', 'retry_last_write', { path, contentRef, expectedHash })
          }
          default:
            return call('stop', 'report_blocked', { reason: 'Observing a competing file edit' })
        }
      },
      'npm test',
      {},
      undefined,
      { userInstruction: 'Add the snapshot provider.' },
    )
    try {
      await fixture.authorize()
      await fixture.executor.settled('coding')
      expect(offered).toBe(true)
      const current = await fixture.store.getNativeCodingSession('native-coding')
      expect(current?.toolReceipts.find((r) => r.id === 'retry')?.result).toMatchObject({
        error: expect.stringMatching(/File hash mismatch/),
      })
      if (action === 'changed') expect(await readFile(local, 'utf8')).toBe(other)
      else await expect(readFile(local)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await fixture.executor.shutdown()
      await fixture.store.close()
      await rm(fixture.root, { recursive: true, force: true, maxRetries: 3 })
    }
  },
  20000,
)

it.each(['read', 'recreate'])(
  'keeps a baseline path ineligible even after %s',
  async (action) => {
    const file = 'baseline.ts',
      initial = 'export const value=1\n'
    const fixture = await codingHarnessFixture(
      async (request) => {
        const results = request.messages.filter((m) => m.role === 'tool')
        if (action === 'recreate') {
          if (!results.length)
            return call('remove', 'delete_file', { path: file, expectedHash: codingDigest(initial) })
          if (results.length === 1)
            return call('restore', 'write_file', { path: file, content: initial, expectedHash: '' })
        }
        const step = results.length - (action === 'recreate' ? 2 : 0)
        if (step === 0) return call('read', 'read_file', { path: file })
        if (step === 1)
          return call('wrong', 'write_file', { path: file, content: 'export const value=2\n', expectedHash: '' })
        return call('stop', 'report_blocked', { reason: 'Baseline fallback cannot use the last rejected write.' })
      },
      'npm test',
      {},
      undefined,
      { userInstruction: 'Review the baseline value.', baselineFiles: { [file]: initial } },
    )
    try {
      await fixture.authorize()
      await fixture.executor.settled('coding')
      const s = await fixture.store.getNativeCodingSession('native-coding')
      if (action === 'recreate')
        expect(s?.toolReceipts.find((r) => r.id === 'restore')?.result).toMatchObject({ changedPaths: [file] })
      const rejected = s?.toolReceipts.find((r) => r.id === 'wrong')?.result
      expect(rejected).toMatchObject({ error: expect.stringContaining('File hash mismatch') })
      expect(JSON.stringify(rejected)).not.toContain('contentRef')
      expect(await readFile(join(s!.binding!.workspaceRoot, 'candidate', file), 'utf8')).toBe(initial)
    } finally {
      await fixture.executor.shutdown()
      await fixture.store.close()
      await rm(fixture.root, { recursive: true, force: true, maxRetries: 3 })
    }
  },
  20000,
)
