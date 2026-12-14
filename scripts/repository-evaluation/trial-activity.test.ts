// @vitest-environment node
import { expect, it } from 'vitest'
import { activityTimes, nativeWindow, openCodeWindow, transmissionTotals } from './trial-activity.mjs'
const start = Date.parse('2026-12-01T10:00:00Z')
const at = (ms: number) => new Date(start + ms).toISOString()
const receipt = {
  id: 'r',
  name: 'apply_patch',
  effect: 'write',
  status: 'completed',
  result: { changedPaths: ['file.ts'] },
}
const change = {
  request: { nativeOperation: { purpose: 'coding' } },
  result: { toolCalls: [{ id: 'r', function: { name: 'apply_patch' } }] },
  completedAt: at(160),
}
const follow = {
  request: { nativeOperation: { purpose: 'coding' }, messages: [{ role: 'tool', tool_call_id: 'r' }] },
  startedAt: at(325),
}
it('ties a real write to its proposal and the next request carrying the result', () => {
  expect(nativeWindow([receipt], [change, follow], start)).toEqual({ lowerMs: 160, upperMs: 325 })
  expect(nativeWindow([receipt], [change], start)).toEqual({ lowerMs: 160, upperMs: null })
  expect(nativeWindow([receipt], [change, { ...follow, startedAt: at(100) }], start)).toBeNull()
  expect(
    nativeWindow(
      [receipt],
      [{ ...change, request: { nativeOperation: { purpose: 'coding-acceptance-plan' } } }, follow],
      start,
    ),
  ).toBeNull()
})
it('does not turn failures, empty changes or a similar request into edits', () => {
  for (const entry of [
    { ...receipt, error: 'hash' },
    { ...receipt, status: 'failed' },
    { ...receipt, result: { changedPaths: [] } },
    { ...receipt, result: { ...receipt.result, executed: false } },
    { ...receipt, result: { ...receipt.result, denied: true } },
    { ...receipt, id: 'other' },
  ])
    expect(nativeWindow([entry], [change, follow], start)).toBeNull()
})
it('only uses an OpenCode completion with a diff and a time', () => {
  const done = { tool: 'edit', status: 'completed', diff: 15, end: start + 5 }
  expect(openCodeWindow([done], start)).toEqual({ lowerMs: 5, upperMs: 5 })
  for (const wrong of [
    { ...done, status: 'error' },
    { ...done, tool: 'bash' },
    { ...done, diff: 0 },
    { ...done, end: start - 1 },
  ])
    expect(openCodeWindow([wrong], start)).toBeNull()
})
it('checks sanitized metadata as a multiset even if two requests overlapped', () => {
  const a = { digest: '1'.repeat(64), bytes: 90, messages: 5, masked: 1, withheld: 2 },
    b = { ...a, digest: '2'.repeat(64) }
  expect(transmissionTotals([a, b], [b, a])).toEqual({ checked: 2, bytes: 180, masked: 2, withheld: 4 })
  expect(() => transmissionTotals([a, b], [b, b])).toThrow()
  expect(() => transmissionTotals([a], [{ ...a, masked: 0 }])).toThrow()
  expect(() => transmissionTotals([a, b], [b])).toThrow()
})

it('counts active request intervals only once and distinguishes a proposal from delivery', () => {
  const author = (a: number, b: number) => ({
    request: { nativeOperation: { purpose: 'coding-acceptance-plan' } },
    startedAt: at(a),
    completedAt: at(b),
  })
  const offer = {
    request: { nativeOperation: { purpose: 'coding' } },
    startedAt: at(40),
    completedAt: at(80),
    result: { toolCalls: [{ function: { name: 'propose_changeset' } }] },
  }
  expect(activityTimes([author(30, 55), author(45, 70), offer, author(150, 200)], start)).toEqual({
    firstOfferMs: 80,
    authorCalls: 3,
    completeAuthorCalls: 3,
    authorRequestMs: 90,
    overlappingCodingMs: 30,
    afterFirstOfferMs: 50,
  })
  expect(activityTimes([{ ...author(30, 60), completedAt: undefined }], start)).toMatchObject({
    firstOfferMs: null,
    authorCalls: 1,
    completeAuthorCalls: 0,
    afterFirstOfferMs: null,
  })
})
