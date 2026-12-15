// @vitest-environment node
import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import {
  authorInputSize,
  verificationTransitions,
  activityTimes,
  nativeWindow,
  openCodeWindow,
  transmissionTotals,
} from './trial-activity.mjs'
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
  const name = 'retry_last_write'
  const retry = { ...change, result: { toolCalls: [{ id: 'r', function: { name } }] } }
  expect(nativeWindow([{ ...receipt, name }], [retry, follow], start)).toEqual({ lowerMs: 160, upperMs: 325 })
  expect(nativeWindow([{ ...receipt, name }], [change, follow], start)).toBeNull()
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

const hash = (n: number) => n.toString(16).padStart(64, '0')
const version = (v: number, implementation: number, test: number) => {
  const target = {
    digest: hash(30 + v),
    files: [
      { path: 'packages/core/src/math.ts', hash: hash(implementation), mode: 420, size: 21 },
      { path: 'packages/core/src/math.test.ts', hash: hash(test), mode: 420, size: 27 },
    ],
  }
  return {
    id: 'v' + v,
    digest: hash(v),
    base: { digest: hash(15) },
    target,
    testPlanDigest: hash(20),
    createdAt: at(v * 200),
    objectiveVersion: 1,
  }
}
const revision = (v: number, ok: boolean) => ({
  revisionDigest: hash(v),
  targetDigest: hash(30 + v),
  testPlanDigest: hash(20),
  environmentDigest: hash(21),
  status: ok ? 'technical_completed' : 'test_failed',
  startedAt: at(v * 200 + 10),
  completedAt: at(v * 200 + 80),
  result: {
    status: ok ? 'passed' : 'failed',
    publicVerification: { status: 'passed' },
    independentVerification: {
      status: ok ? 'passed' : 'failed',
      planDigest: hash(40),
      checkedCriteria: ['a', 'b'],
      failedCriteria: ok ? [] : ['b'],
      invalidCriteria: [],
    },
  },
})
it('tracks a private failure followed by the same checks on a code-only repair', () => {
  const attempts = [revision(1, false), revision(2, true)]
  const revisions = [version(1, 9, 11), version(2, 10, 11)]
  expect(verificationTransitions({ revisions, deliveryEvidence: attempts })).toEqual({ failures: 1, repairs: 1 })
  for (const mutation of [
    (r: typeof revisions) => {
      r[1]!.target.files[1]!.hash = hash(12)
    },
    (r: typeof revisions) => {
      r[1]!.target.files[0]!.hash = hash(9)
    },
    (r: typeof revisions) => {
      r[1]!.objectiveVersion = 2
    },
    (r: typeof revisions) => {
      r[1]!.base.digest = hash(46)
    },
    (r: typeof revisions) => {
      r[1]!.createdAt = at(220)
    },
    (r: typeof revisions) => {
      r[1]!.target.files[1]!.mode = 493
    },
    (r: typeof revisions) => {
      r[1]!.target.files.pop()
    },
  ]) {
    const values = structuredClone(revisions)
    mutation(values)
    expect(verificationTransitions({ revisions: values, deliveryEvidence: attempts }).repairs).toBe(0)
  }
  for (const edit of [
    (r: typeof attempts) => {
      r[1]!.result.independentVerification.checkedCriteria.pop()
    },
    (r: typeof attempts) => {
      r[1]!.result.independentVerification.planDigest = hash(77)
    },
    (r: typeof attempts) => {
      r[1]!.environmentDigest = hash(67)
    },
    (r: typeof attempts) => {
      r[0]!.result.publicVerification.status = 'failed'
    },
    (r: typeof attempts) => {
      r[0]!.result.independentVerification.status = 'invalid'
    },
    (r: typeof attempts) => {
      r[1]!.targetDigest = hash(51)
    },
    (r: typeof attempts) => {
      r[1]!.testPlanDigest = hash(35)
    },
  ]) {
    const values = structuredClone(attempts)
    edit(values)
    expect(verificationTransitions({ revisions, deliveryEvidence: values }).repairs).toBe(0)
  }
  expect(verificationTransitions({ revisions, deliveryEvidence: attempts.slice().reverse() }).repairs).toBe(0)
})

it('counts only private author input and verifies references against the earlier message', () => {
  const files = Array(1050).fill('测试')
  const original = JSON.stringify({ files })
  const digest = createHash('sha256').update(JSON.stringify(files)).digest('hex')
  const next = (ref: string) => JSON.stringify({ reusedEvidence: { instruction: 'repeat', files: ref } })
  const user = (content: string) => ({ role: 'user', content })
  const call = (messages: unknown[], purpose = 'coding-acceptance-plan') => ({
    request: { messages, nativeOperation: { purpose } },
  })
  const messages = [user(original), { role: 'assistant', content: '' }, { role: 'tool', content: 'x' }]
  const actual = [...messages, user(next(digest))]
  const repeated = [...messages, user(original)]
  const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v))
  expect(authorInputSize([call(actual), call(repeated), call(repeated, 'coding')])).toEqual({
    bytes: bytes(actual) + bytes(repeated),
    expandedBytes: 2 * bytes(repeated),
    references: 1,
    referencedCalls: 1,
  })
  expect(() => authorInputSize([call([...messages, user(next('0'.repeat(64)))])])).toThrow(/author reference/)
  expect(() => authorInputSize([call([user(next(digest))])])).toThrow(/author reference/)
})
