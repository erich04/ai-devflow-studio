// @vitest-environment node
import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { applyReadPatch, rejectedFragment } from './read-patch'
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
  expect(developmentState(s, 6)).toMatchObject({ next: 'replan', action: expect.stringContaining('beforeRange') })
  s.objectiveVersion++
  expect(rejectedFragment(s, path, current, content)).toBe(false)
  expect(developmentState(s, 6).action).not.toContain('beforeRange')
})
