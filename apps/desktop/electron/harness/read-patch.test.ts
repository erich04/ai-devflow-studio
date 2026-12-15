// @vitest-environment node
import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { applyReadPatch, copiedPlaceholder, rejectedFragment } from './read-patch'
import { editReference } from './edit-reference'
import { createNativeCodingSession } from '../native-coding-session'
import { developmentState } from './development'
import { codingDigest } from '../coding-candidate-workspace'
import { codingHarnessFixture, codingToolReply as call } from '../native-coding-test-fixture'

const path = 'parser.ts'
const line = String.raw`const words = (s: string) => /\w+/u.test(s)`
const source = [
  '// Public helpers use the local pattern below.',
  line,
  'export function match(s: string) { return words(s) }',
  '',
].join('\r\n')
const after = String.raw`const words = (s: string) => /\w{2,}/u.test(s)`
const problem = { path, before: line.replaceAll('\\', '\\\\'), after, expectedHash: codingDigest(source) }

it('protects the rest of a module if a failed hunk is sent as a whole file and supports an explicit range on the same read', async () => {
  let step = 0,
    ref = ''
  const f = await codingHarnessFixture(
    async (turn) => {
      const result = turn.messages.at(-1)
      if (result?.role === 'tool' && result.tool_call_id === 'scope') ref = JSON.parse(result.content).editRef
      switch (step++) {
        case 0:
          return call('read', 'read_file', { path })
        case 1:
          return call('fail', 'apply_patch', problem)
        case 2:
          return call('scope', 'read_ranges', { path, ranges: [{ startLine: 2, limit: 1 }] })
        case 3:
          return call('fragment', 'write_file', { path, expectedHash: ref, content: after + '\n' })
        case 4:
          return call('verify', 'read_file', { path })
        case 5:
          return call('retry', 'apply_patch', {
            path,
            expectedHash: ref,
            before: '',
            beforeRange: { startLine: 2, limit: 1 },
            after,
          })
        case 6:
          return call('check', 'read_file', { path })
        default:
          return call('done', 'report_blocked', { reason: 'done' })
      }
    },
    'npm test',
    {},
    undefined,
    { userInstruction: 'Update parser.ts.', baselineFiles: { [path]: source } },
  )
  try {
    await f.authorize()
    await f.executor.settled('coding')
    const s = await f.store.getNativeCodingSession('native-coding')
    const item = (id: string) => s!.toolReceipts.find((r) => r.id === id)
    expect(item('scope')?.result).toMatchObject({ ranges: [{ content: line + '\r' }] })
    expect(item('fail')?.result).toMatchObject({ error: expect.stringContaining('backslashes') })
    expect(item('fragment')?.result).toMatchObject({ error: expect.stringContaining('beforeRange') })
    expect(item('verify')?.result).toMatchObject({ hash: codingDigest(source) })
    expect(item('retry')?.result).toMatchObject({ changedPaths: [path] })
    expect(item('check')?.result).toMatchObject({ content: source.replace(line, after) })
  } finally {
    await f.executor.shutdown()
    await f.store.close()
    await rm(f.root, { recursive: true, force: true, maxRetries: 3 })
  }
})

function page(original = 'alpha\nbeta\ngamma\n', visible = 'alpha\nbeta', startLine = 1) {
  const s = createNativeCodingSession({
    id: 'r',
    codingRunId: 'c',
    workflowRunId: 'w',
    nodeId: 'build',
    localProjectId: 'project',
    model: 'local',
    providerId: 'p',
    objective: 'Edit a module',
    now: new Date().toISOString(),
  })
  const current = { hash: codingDigest(original), bytes: Buffer.from(original) }
  const editRef = editReference(s, path, current.hash)
  const data = { path, hash: current.hash, content: visible, startLine, editRef }
  s.toolReceipts.push({
    id: 'seen',
    name: 'read_file',
    input: { path },
    inputDigest: 'e'.repeat(64),
    objectiveVersion: s.objectiveVersion,
    effect: 'read',
    status: 'completed',
    result: data,
  })
  s.transcript.push({ role: 'tool', tool_call_id: 'seen', content: JSON.stringify(data) })
  const patch = { before: '', after: 'new', beforeRange: { startLine: 2, limit: 1 } }
  const execute = () => applyReadPatch(s, path, current, patch)
  return { s, current, editRef, data, patch, execute }
}

it('requires complete visible bytes, the right file and one matching read in the current objective', () => {
  const { s, current, patch, execute } = page()
  const cannot = () => expect(execute).toThrow(/unmasked range/)
  expect(execute()).toBe('alpha\nnew\ngamma\n')
  expect(() => applyReadPatch(s, 'other.ts', current, patch)).toThrow(/unmasked range/)
  expect(() => applyReadPatch(s, path, { ...current, hash: '0'.repeat(64) }, patch)).toThrow(/unmasked range/)
  expect(() =>
    applyReadPatch(s, path, current, { ...patch, additional: [{ before: 'alpha', after: 'no' }] }),
  ).toThrow(/unmasked range/)
  expect(() => applyReadPatch(s, path, current, { ...patch, before: 'beta' })).toThrow(/unmasked range/)
  patch.beforeRange.limit = 2
  cannot()
  patch.beforeRange.limit = 1
  s.objectiveVersion++
  cannot()
  s.objectiveVersion--
  s.transcript.pop()
  cannot()
  s.transcript.push({
    role: 'tool',
    tool_call_id: 'seen',
    content: JSON.stringify({ path: 'offloaded', length: 10 }),
  })
  cannot()
})
it('preserves BOM and line endings, and cannot infer masked, partial, misplaced or ambiguous anchors', () => {
  const p = page('\uFEFFleft\r\nright\r\nnext\r\n', 'left\r\nright\r')
  p.patch.beforeRange = { startLine: 1, limit: 2 }
  p.patch.after = 'first\nsecond'
  expect(p.execute()).toBe('\uFEFFfirst\r\nsecond\r\nnext\r\n')
  const protectedText = '[REDACTED:local_absolute_path]'
  for (const input of [
    page('alpha\n/private/something', 'alpha\n' + protectedText),
    page('alpha\n' + protectedText, 'alpha\n' + protectedText),
    page('alpha\nbeta longer'),
    page('alpha\nother\nbeta', 'beta', 2),
    page('alpha\nbeta\nbeta'),
  ])
    expect(input.execute).toThrow(/Patch context/)
})

it('tracks the rejected replacement on these bytes across reads and suggests a bounded alternative', () => {
  const { s, current, editRef } = page('long surrounding file\nold\nmore surrounding code\n', 'old', 2)
  const reject = (id: string) =>
    s.toolReceipts.push({
      id,
      name: 'apply_patch',
      effect: 'write',
      input: { path, expectedHash: editRef, before: 'missing', after: 'local edit' },
      inputDigest: 'a'.repeat(64),
      objectiveVersion: s.objectiveVersion,
      status: 'completed',
      result: { error: 'Patch context was not found. No edit was applied.' },
    })
  reject('a')
  s.toolReceipts.push({ ...s.toolReceipts[0]!, id: 'next-read' })
  reject('b')
  const content = Buffer.from('local edit\n')
  expect(rejectedFragment(s, path, current, content)).toBe(true)
  expect(rejectedFragment(s, path, current, Buffer.from('a different edit'))).toBe(false)
  expect(rejectedFragment(s, path, { ...current, hash: '0'.repeat(64) }, content)).toBe(false)
  expect(rejectedFragment(s, 'other.ts', current, content)).toBe(false)
  s.toolReceipts.at(-1)!.input.additional = [{ before: 'other', after: 'second fragment' }]
  expect(rejectedFragment(s, path, current, Buffer.from('second fragment'))).toBe(true)
  expect(rejectedFragment(s, path, current, Buffer.alloc(0))).toBe(false)
  s.toolReceipts.at(-1)!.input.additional = [{ before: 'delete this', after: '' }]
  expect(rejectedFragment(s, path, current, Buffer.alloc(0))).toBe(true)
  expect(rejectedFragment(s, path, current, Buffer.from('\r\n'))).toBe(true)
  const repeat = developmentState(s, 6)
  expect(repeat).toMatchObject({ next: 'replan', action: expect.stringContaining('beforeRange') })
  expect(repeat.action).toContain('Discard the failed assumption')
  s.objectiveVersion++
  expect(rejectedFragment(s, path, current, content)).toBe(false)
  expect(developmentState(s, 6).action).not.toContain('beforeRange')
})

it('prevents read placeholders from leaking into the candidate, including a deliberate whole-file rewrite', async () => {
  const file = ['// file /private/fixture/sample.txt', 'export const count = 3', ''].join('\n')
  const masked = '[REDACTED:local_absolute_path]'
  let step = 0,
    ref = '',
    preview = ''
  const f = await codingHarnessFixture(
    async (turn) => {
      const result = turn.messages.at(-1)
      if (result?.role === 'tool' && result.tool_call_id === 'show') {
        const read = JSON.parse(result.content)
        ref = read.editRef
        preview = read.ranges[0].content
      }
      switch (step++) {
        case 0:
          return call('show', 'read_ranges', { path, ranges: [{ startLine: 1, limit: 2 }] })
        case 1:
          return call('whole', 'write_file', {
            path,
            expectedHash: ref,
            content: preview.replace('3', '4'),
            confirmWholeFile: true,
          })
        case 2:
          return call('safe', 'read_file', { path })
        case 3:
          return call('part', 'apply_patch', {
            path,
            before: 'count = 3',
            after: 'count = 4 // ' + masked,
            expectedHash: ref,
          })
        case 4:
          return call('verify', 'read_file', { path })
        case 5:
          return call('repair', 'apply_patch', {
            path,
            before: 'count = 3',
            after: 'count = 4',
            expectedHash: ref,
          })
        case 6:
          return call('check', 'read_file', { path })
        default:
          return call('end', 'report_blocked', { reason: 'done' })
      }
    },
    'npm test',
    {},
    undefined,
    { userInstruction: 'Update count in parser.ts.', baselineFiles: { [path]: file } },
  )
  try {
    await f.authorize()
    await f.executor.settled('coding')
    const s = await f.store.getNativeCodingSession('native-coding')
    const result = (id: string) => s!.toolReceipts.find((r) => r.id === id)?.result
    expect(preview).toContain(masked)
    for (const id of ['whole', 'part'])
      expect(result(id)).toMatchObject({ error: expect.stringContaining('redacted placeholder') })
    for (const id of ['safe', 'verify']) expect(result(id)).toMatchObject({ hash: codingDigest(file) })
    expect(result('check')).toMatchObject({ hash: codingDigest(file.replace('3', '4')) })
    expect(JSON.stringify(s!.transcript)).not.toContain('fixture/sample.txt')
  } finally {
    await f.executor.shutdown()
    await f.store.close()
    await rm(f.root, { recursive: true, force: true, maxRetries: 3 })
  }
})

it('does not block an existing test literal, a different task or a marker never shown for this path', () => {
  const tag = '[REDACTED:local_absolute_path]'
  const { s, current } = page(tag + '\ntext', tag)
  expect(copiedPlaceholder(s, path, current, Buffer.from(tag + '\nchanged'))).toBe(false)
  expect(copiedPlaceholder(s, path, current, Buffer.from('[REDACTED:cookie]'))).toBe(false)
  const next = { hash: '0'.repeat(64), bytes: Buffer.from('intervening rewrite') }
  expect(copiedPlaceholder(s, path, next, Buffer.from(tag))).toBe(true)
  expect(copiedPlaceholder(s, 'other.ts', next, Buffer.from(tag))).toBe(false)
  s.objectiveVersion++
  expect(copiedPlaceholder(s, path, next, Buffer.from(tag))).toBe(false)
})

it.each(['search_text', 'inspect_diff'] as const)(
  'includes %s previews without granting line replacement authority',
  (name) => {
    const { s, current, execute } = page()
    const marker = '[REDACTED:local_absolute_path]'
    const after = Buffer.from('// ' + marker + '\nnew text')
    const receipt = s.toolReceipts[0]!
    const info = { path, hash: current.hash }
    receipt.name = name
    receipt.input = name === 'inspect_diff' ? { path } : { query: 'gamma' }
    receipt.result =
      name === 'inspect_diff'
        ? { path, beforeHash: current.hash, content: JSON.stringify({ before: marker }) }
        : { matches: [{ ...info, text: 'nearby', context: [marker, 'nearby'] }] }
    expect(copiedPlaceholder(s, path, current, after)).toBe(true)
    expect(copiedPlaceholder(s, 'other.ts', current, after)).toBe(false)
    expect(execute).toThrow(/unmasked range/)
    receipt.result = { ...(receipt.result as object), denied: true }
    expect(copiedPlaceholder(s, path, current, after)).toBe(false)
  },
)

it('recognises a marker split over several diff pages only within one path and snapshot', () => {
  const { s, current } = page()
  const marker = '[REDACTED:local_absolute_path]'
  const replacement = Buffer.from('copied ' + marker)
  const diff = JSON.stringify({ before: 'a', after: 'prefix ' + marker + ' suffix' })
  const part = (offset: number, limit: number, hash = current.hash) => ({
    ...s.toolReceipts[0]!,
    name: 'inspect_diff',
    id: 'diff-' + offset,
    input: { path, offset, limit },
    result: { path, afterHash: hash, content: diff.slice(offset, offset + limit) },
  })
  const start = diff.indexOf(marker)
  const copied = () => copiedPlaceholder(s, path, current, replacement)
  s.toolReceipts.push(part(start + 20, 17), part(start - 5, 16), part(start + 9, 5))
  expect(copied()).toBe(false)
  s.toolReceipts.push(part(start + 10, 10, 'a'.repeat(64)))
  expect(copied()).toBe(false)
  s.toolReceipts.push(part(start + 12, 9))
  expect(copied()).toBe(true)
  s.objectiveVersion++
  expect(copied()).toBe(false)
})
