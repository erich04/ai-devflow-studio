// @vitest-environment node
import { expect, it } from 'vitest'
import { validateNativeHistory, type NativeConversationRequest } from '@ai-devflow/shared'
import { boundedContext } from './native-coding-context-fixture'
import { codingContext, codingHistory, codingProjection } from './native-coding-context'
import { codingRequestBudget } from './harness/capacity'

function setup(limit: number, remaining?: { calls: number; bytes: number; previousBytes: number }) {
  const { provider, input, session } = boundedContext(8, limit, 3500)
  const policy = provider.resolveRequestPolicy!
  provider.resolveRequestPolicy = (opts) => ({
    ...policy(opts),
    contextTokens: 128000,
    ...(remaining ? { dispatchRemaining: remaining } : {}),
  })
  const request: NativeConversationRequest = {
    ...input,
    tools: [
      { type: 'function', function: { name: 'read_history', description: 'Recover archived results', parameters: {} } },
    ],
  }
  session.transcript.push({ role: 'user', content: 'Preserve public IDs' })
  return { provider, request, session }
}

it('does not summarize just because the serialized body is over 80 percent of a byte limit', () => {
  const { provider, request, session } = setup(36000)
  const budget = codingRequestBudget(provider, request)
  expect(budget.bytes).toBeGreaterThan(36000 * 0.8)
  expect(budget.blockedBy).toBeNull()
  const context = codingContext(session, provider, request)
  expect(context.compact).toBeUndefined()
  expect(context.local).toBeUndefined()
  expect(context.request.messages).toEqual(session.transcript)
})

it.each(['payload_bytes', 'task_bytes'] as const)(
  'projects only older closed outputs for %s, keeping the latest pair and correction',
  (reason) => {
    const task = reason === 'task_bytes'
    const { provider, request, session } = setup(
      task ? 96000 : 14500,
      task ? { bytes: 43000, calls: 6, previousBytes: 11000 } : undefined,
    )
    const raw = structuredClone(session.transcript)
    const context = codingContext(session, provider, request, '{"steps":{"remainingIncludingThisCall":6}}')
    expect(context.compact).toBeUndefined()
    expect(context.local?.receipt).toMatchObject({ reason, boundary: 'transport_budget' })
    expect(codingRequestBudget(provider, context.request).bytes).toBeLessThan(14500)
    expect(JSON.stringify(context.request.messages)).toContain('read_history')
    validateNativeHistory(context.request.messages)
    session.compactions.push(codingProjection(session, context.local!, 'local'))
    const view = codingHistory(session)
    expect(view.slice(-4)).toEqual(raw.slice(-4))
    expect(view[0]).toEqual(raw[0])
    expect(session.transcript).toEqual(raw)
    expect(JSON.stringify(session.transcript[3])).toContain('UNNEEDED_RAW_TAIL')
    const same = codingContext(session, provider, request)
    expect(same.local).toBeUndefined()
  },
)

it.each([
  { limit: 14000, keep: true, remaining: undefined },
  { limit: 9500, keep: false, remaining: undefined },
  { limit: 14000, keep: true, remaining: { calls: 4, bytes: 42000, previousBytes: 12000 } },
  { limit: 14000, keep: false, remaining: { calls: 4, bytes: 28000, previousBytes: 12000 } },
  { limit: 96000, keep: true, remaining: { calls: 1, bytes: 14000, previousBytes: 12000 } },
])('fits a failed parallel batch to the available bytes ($limit, $remaining)', ({ limit, remaining, keep }) => {
  const { provider, request, session } = setup(limit, remaining)
  const raw = session.transcript
  const call = raw[1]
  if (call?.role !== 'assistant' || raw[2]?.role !== 'tool' || raw[3]?.role !== 'tool') throw Error()
  call.tool_calls![0]!.function = { name: 'run_test_plan', arguments: '{}' }
  const result = { status: 'failed', exitCode: 1, output: 'failed subtotal ' + 'x'.repeat(3300) }
  raw[3].content = JSON.stringify(result)
  raw[2].content = 'parallel evidence ' + 'x'.repeat(512)
  session.toolReceipts.push({
    id: 'r0',
    name: 'run_test_plan',
    input: {},
    inputDigest: 'b'.repeat(64),
    effect: 'command',
    status: 'completed',
    objectiveVersion: session.objectiveVersion,
    result,
  })
  const original = structuredClone(raw)
  expect(codingRequestBudget(provider, request).blockedBy).toBe(limit === 96000 ? 'task_bytes' : 'payload_bytes')
  const context = codingContext(session, provider, request)
  const { messages } = context.request
  validateNativeHistory(messages)
  expect(codingRequestBudget(provider, context.request).blockedBy).toBeNull()
  expect(context.compact).toBeUndefined()
  expect(context.local?.receipt.boundary).toBe('transport_budget')
  for (const i of [2, 3]) {
    if (keep) expect(messages[i]).toEqual(original[i])
    else expect(messages[i]).toMatchObject({ content: expect.stringContaining('read_history') })
  }
  expect(messages.slice(-4)).toEqual(original.slice(-4))
  expect(raw).toEqual(original)
})

it('checks dispatch reserves on the final coding request, including optional hints', () => {
  const { session, request, provider } = setup(14000)
  session.toolReceipts.push({
    id: 'r0',
    name: 'read_file',
    effect: 'read',
    input: {},
    inputDigest: 'a'.repeat(64),
    objectiveVersion: session.objectiveVersion,
    status: 'completed',
    error: 'failed read',
  })
  const resolve = provider.resolveRequestPolicy!
  const withBudget = (bytes: number, limit = 14000) => {
    provider.resolveRequestPolicy = (r) => ({
      ...resolve(r),
      maxInputBytes: limit,
      dispatchRemaining: { calls: 3, bytes, previousBytes: 10000 },
    })
    return codingContext(session, provider, request, '{}')
  }
  const first = codingContext(session, provider, request, '{}')
  expect(first.request.messages[3]).toEqual(session.transcript[3])
  const size = codingRequestBudget(provider, first.request).bytes
  const tight = withBudget(3 * size)
  expect(tight.request.messages[3]).toEqual(session.transcript[3])
  expect(codingRequestBudget(provider, tight.request).bytes).toBeLessThanOrEqual(size)
  const spare = withBudget(3 * size + 5000)
  expect(codingRequestBudget(provider, spare.request).bytes).toBeGreaterThan(size)
  // A per-task reserve alone also needs the smaller fallback when it saves a turn.
  const soft = withBudget(3 * size - 1, 96000)
  expect(soft.request.messages[3]).toMatchObject({ content: expect.stringContaining('read_history') })
  expect(codingRequestBudget(provider, soft.request).bytes * 3).toBeLessThan(3 * size)
})

it('tries a local projection first under combined byte and token pressure', () => {
  const { session, provider, request } = setup(14000)
  const resolve = provider.resolveRequestPolicy!
  const { tokens, outputTokens, safetyTokens } = codingRequestBudget(provider, request)
  provider.resolveRequestPolicy = (r) => ({
    ...resolve(r),
    contextTokens: safetyTokens + outputTokens + Math.ceil(tokens * 1.1),
  })
  expect(codingRequestBudget(provider, request)).toMatchObject({
    tokenPressure: 'soft',
    blockedBy: 'payload_bytes',
  })
  const result = codingContext(session, provider, request, '{}')
  expect(result.local?.receipt.boundary).toBe('transport_budget')
  expect(result.compact).toBeUndefined()
  expect(codingRequestBudget(provider, result.request)).toMatchObject({ tokenPressure: 'normal', blockedBy: null })
})

it('refuses mandatory oversized bodies and unavailable recovery without sending a summary', () => {
  const { provider, request, session } = setup(500)
  expect(() => codingContext(session, provider, request)).toThrow(/payload_bytes/)
  const { provider: other } = setup(16000)
  expect(() => codingContext(session, other, { ...request, tools: [] })).toThrow(/payload_bytes/)
  expect(session.compactions).toHaveLength(0)
})

it('does not spend a model step on a summary when task dispatch is already exhausted', () => {
  const { provider, request, session } = setup(32000, { calls: 0, bytes: 90000, previousBytes: 100 })
  expect(() => codingContext(session, provider, request)).toThrow(/task_calls/)
})

it('rechecks both the summary envelope and the rebuilt turn, even during the post-summary grace period', async () => {
  const { provider, request, session } = setup(96000)
  const { codingDigest } = await import('./coding-candidate-workspace')
  const initial = provider.resolveRequestPolicy!
  provider.resolveRequestPolicy = (input) => ({
    ...initial(input),
    contextTokens: 8000 + 4096 + 7600,
    maxInputBytes:
      input.maxOutputTokens === 4096 &&
      'tools' in input &&
      (input as NativeConversationRequest).tools[0]?.function.name === 'compact_context'
        ? 16
        : 96000,
  })
  expect(() => codingContext(session, provider, request)).toThrow(/token_window/)
  provider.resolveRequestPolicy = (input) => ({ ...initial(input), contextTokens: 8000 + 4096 + 7600 })
  const compact = codingContext(session, provider, request)
  expect(compact.compact).toBeDefined()
  expect(codingRequestBudget(provider, compact.request).blockedBy).toBeNull()
  const identity = 'a'.repeat(64)
  session.attempts.push({
    id: 'summary',
    operationKey: 'summary-step',
    requestDigest: identity,
    step: 1,
    objectiveVersion: 1,
    createdAt: session.createdAt,
    status: 'completed',
  })
  const through = session.transcript.length
  session.compactions.push({
    through,
    sourceDigest: codingDigest(JSON.stringify(session.transcript)),
    summary: 'Navigation',
    attemptId: 'summary',
    createdAt: session.createdAt,
  })
  provider.resolveRequestPolicy = (input) => ({ ...initial(input), contextTokens: 8000 + 4096 + 2 })
  expect(() => codingContext(session, provider, request)).toThrow(/token_window/)
})
