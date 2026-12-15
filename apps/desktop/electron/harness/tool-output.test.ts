// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import {
  createFakeAgentProvider,
  resolveRequestPolicy,
  requestInputTokenBound,
  type AgentProvider,
  type NativeConversationRequest,
  type NativeToolMessage,
} from '@ai-devflow/shared'
import {
  createNativeCodingSession,
  parseNativeCodingSession,
  updateNativeCodingSession,
} from '../native-coding-session'
import { codingHistory, codingProjection, runtimeStateMarker, withRuntimeState } from '../native-coding-context'
import { codingRequestBudget } from './capacity'
import { planDelivery } from './delivery-budget'
import { offeredTools } from './tool-menu'
import { recoverToolOutput } from './tool-output'
import { fitTaskBudget } from './task-budget'

const now = '2026-12-15T12:00:00.000Z'
const model = 'deepseek-flash'
const clock = { now, verified: true, steps: 12, milliseconds: 200_000 }
const policy: NonNullable<AgentProvider['resolveRequestPolicy']> = (input) =>
  resolveRequestPolicy({ ...input, model, baseUrl: 'https://api.deepseek.com' })

function scenario() {
  const provider: AgentProvider = {
    ...createFakeAgentProvider(),
    model,
    id: 'deepseek',
    serializeNativeRequest: (r) => JSON.stringify(r),
    resolveRequestPolicy: policy,
  }
  const session = createNativeCodingSession({
    id: 'agent',
    localProjectId: 'local',
    codingRunId: 'c',
    workflowRunId: 'w',
    nodeId: 'n',
    objective: 'Keep this user requirement',
    providerId: provider.id,
    model,
    now,
  })
  session.taskBudget = {
    taskId: 'task',
    rootId: 'root',
    maxTokens: 1_000_000,
    rootMaxTokens: 1_000_000,
    maxCostUsd: 1,
    rootMaxCostUsd: 1,
  }
  session.steps = 1
  session.invalidToolBatches = 1
  function batch(...names: string[]) {
    const calls = names.map((name, i) => ({
      id: 't' + (session.toolReceipts.length + i),
      type: 'function' as const,
      function: { name, arguments: '{}' },
    }))
    session.transcript.push({ role: 'assistant', content: null, tool_calls: calls })
    for (const {
      id,
      function: { name },
    } of calls) {
      const result = name === 'list_directory' ? { entries: ['a'.repeat(7000)] } : { files: ['a'.repeat(7000)] }
      session.transcript.push({ role: 'tool', tool_call_id: id, content: JSON.stringify(result) })
      session.toolReceipts.push({
        id,
        name,
        input: {},
        inputDigest: 'a'.repeat(64),
        objectiveVersion: 1,
        effect: 'read',
        status: 'completed',
        result,
      })
    }
  }
  batch('glob_files', 'read_file', 'search_text')
  batch('list_directory', 'glob_files')
  batch('glob_files', 'list_directory')
  const messages: NativeToolMessage[] = [...session.transcript]
  const notice = 'Try a smaller action.'
  session.transcript.push({ role: 'user', content: notice })
  messages.push({ role: 'user', content: notice + '\n\n' + runtimeStateMarker + '{"step":2}' })
  const request: NativeConversationRequest = {
    systemPrompt: 'code',
    messages,
    maxOutputTokens: 8192,
    tools: ['apply_patch', 'read_history'].map((name) => ({
      type: 'function',
      function: { name, description: '', parameters: { type: 'object', properties: {} } },
    })),
  }
  const usage = { inputTokens: 4000, outputTokens: 8192 }
  session.attempts.push({
    id: 'attempt',
    operationKey: 'key',
    step: 1,
    status: 'completed',
    createdAt: now,
    completedAt: now,
    requestDigest: 'c'.repeat(64),
    objectiveVersion: 1,
    capacity: codingRequestBudget(provider, request),
    usage,
    error: 'stopped',
    toolOutputTruncated: true,
  })
  const wire = JSON.stringify(request)
  const tight = () => {
    session.taskBudget!.maxTokens =
      usage.inputTokens + usage.outputTokens + 2 * (requestInputTokenBound(wire) + 6000)
  }
  const retry = (plan = planDelivery(session, [session], clock)) =>
    recoverToolOutput(session, provider, request, plan)
  return { provider, session, request, tight, retry }
}
afterEach(() => vi.unstubAllEnvs())

function ordinaryTurn() {
  const { session, request, provider } = scenario()
  session.transcript.pop()
  const state = JSON.stringify({ counters: { remaining: 17 } })
  request.messages = withRuntimeState(session.transcript, state)
  request.maxOutputTokens = 2048
  session.attempts.length = 0
  session.invalidToolBatches = 0
  const plan = planDelivery(session, [session], clock)
  const bytes = requestInputTokenBound(JSON.stringify(request))
  plan.remainingTokens = bytes - 6000
  const tryFit = (registered = request.tools) =>
    fitTaskBudget(session, provider, request, plan, {
      serialized: JSON.stringify(request),
      originalOutput: 8192,
      registered,
    })
  return { session, request, provider, plan, tryFit, bytes }
}

it('fits a shortfall on the last call while keeping the latest group, source and dynamic tool state intact', () => {
  const { session, request, plan, tryFit } = ordinaryTurn()
  plan.steps = 1
  const reader = request.tools.pop()!
  const menu = { ...reader, function: { ...reader.function, name: 'load_tools' } }
  request.tools.push(menu)
  const catalog = [...request.tools, reader]
  const prior = structuredClone({ session, request })
  expect(tryFit()).toBeUndefined()
  const next = tryFit(catalog)!
  expect(next.local.receipt.compactedToolResults).toBe(3)
  expect(next.request.messages.slice(-3)).toEqual(request.messages.slice(-3))
  expect(next.request.messages.slice(3, 5)).toEqual(request.messages.slice(3, 5))
  expect(next.serialized).toBe(
    JSON.stringify({
      ...request,
      tools: catalog,
      messages: next.request.messages,
      maxOutputTokens: next.request.maxOutputTokens,
    }),
  )
  expect(requestInputTokenBound(next.serialized) + next.request.maxOutputTokens).toBeLessThanOrEqual(
    plan.remainingTokens!,
  )
  expect({ session, request }).toEqual(prior)
  session.compactions.push(codingProjection(session, next.local, 'last'))
  expect(offeredTools(session, catalog)).toEqual(catalog)
  expect(codingHistory(session).at(-1)).toEqual(session.transcript.at(-1))
})

it('retains a text-only assistant message with its separate wire-only runtime state', () => {
  const { session, request, tryFit } = ordinaryTurn()
  const assistant = { role: 'assistant' as const, content: 'I will check the caller.' }
  session.transcript.push(assistant)
  request.messages = withRuntimeState(session.transcript, '{"remaining":2}')
  const next = tryFit()
  expect(next?.request.messages.slice(-2)).toEqual(request.messages.slice(-2))
  expect(next?.local.messages.at(-1)).toEqual(assistant)
  session.compactions.push(codingProjection(session, next!.local, 'tail'))
  expect(codingHistory(session).at(-1)).toEqual(assistant)
})

it('leaves a full request at the exact peak charge unchanged despite inverse rounding', () => {
  const { request, plan, tryFit } = ordinaryTurn()
  request.systemPrompt += 'x'.repeat(183616 - Buffer.byteLength(JSON.stringify(request)))
  expect(requestInputTokenBound(JSON.stringify(request))).toBe(191808)
  plan.remainingTokens = 400000
  plan.remainingUsd = 0.06
  expect(!!tryFit()).toBe(false)
  plan.remainingUsd -= 0.0000003
  expect(tryFit()?.local.receipt.compactedToolResults).toBe(3)
})

it('only shortens an unaffordable minimum, rechecking the reader size and the actual policy', () => {
  const { plan, bytes, provider, request, tryFit } = ordinaryTurn()
  plan.remainingTokens = bytes + 2048
  expect(tryFit()).toBeUndefined()
  plan.remainingTokens--
  expect(tryFit()?.request.maxOutputTokens).toBe(8192)
  const reader = request.tools.pop()!
  request.tools.push({ ...reader, function: { ...reader.function, name: 'load_tools' } })
  expect(
    tryFit([...request.tools, { ...reader, function: { ...reader.function, description: 'x'.repeat(22000) } }]),
  ).toBeUndefined()
  request.tools.push(reader)
  const fit = tryFit()!
  const bound = requestInputTokenBound(fit.serialized)
  plan.remainingTokens = bound + 2444
  expect(tryFit()?.request.maxOutputTokens).toBe(2444)
  plan.remainingTokens = bound + 2047
  expect(tryFit()).toBeUndefined()
  plan.remainingTokens = bytes
  provider.resolveRequestPolicy = (r) => ({ ...policy(r), capability: 'compatible-unverified' })
  expect(tryFit()).toBeUndefined()
  provider.resolveRequestPolicy = (r) => ({
    ...policy(r),
    dispatchRemaining: { bytes: 1000, calls: 2, previousBytes: 0 },
  })
  expect(tryFit()).toBeUndefined()
  provider.resolveRequestPolicy = (r) => ({
    ...policy(r),
    maxOutputTokens: r.maxOutputTokens === 2048 ? 2048 : 4000,
  })
  expect(tryFit()).toBeUndefined()
})

it('rejects altered tool tails, incomplete accounts and mixed or disabled scopes', () => {
  const { session, plan, tryFit, request } = ordinaryTurn()
  const clean = { ...plan }
  for (const patch of [
    { pendingSettlement: true },
    { steps: 0 },
    { local: true },
    { remainingTokens: null },
    { remainingUsd: null },
    { prices: null },
  ]) {
    Object.assign(plan, patch)
    expect(tryFit()).toBeUndefined()
    Object.assign(plan, clean)
  }
  for (const flag of ['DEVFLOW_LONG_CONTENT_ENABLED', 'DEVFLOW_STEP_RECOVERY_ENABLED']) {
    vi.stubEnv(flag, '0')
    expect(tryFit()).toBeUndefined()
    vi.unstubAllEnvs()
  }
  session.mode = 'fast'
  expect(tryFit()).toBeUndefined()
  session.mode = 'agent'
  expect(tryFit()).toBeDefined()
  const tail = request.messages.at(-1)!
  if (tail.role !== 'tool') throw Error('Expected a tool result')
  request.messages[request.messages.length - 1] = { ...tail, tool_call_id: 'other' }
  expect(tryFit()).toBeUndefined()
  request.messages[request.messages.length - 1] = {
    ...tail,
    content: JSON.stringify({ error: true, devflowRuntimeState: { step: 1 } }),
  }
  expect(tryFit()).toBeUndefined()
})

it('keeps the whole request if the larger response and a follow-up both fit', () => {
  const { session, request, retry } = scenario()
  const original = structuredClone({ session, request })
  const next = retry()
  expect(next?.request.maxOutputTokens).toBe(16384)
  expect(next?.local).toBeUndefined()
  expect(next?.serialized).toBe(JSON.stringify({ ...request, maxOutputTokens: 16384 }))
  expect({ session, request }).toEqual(original)
})

it('folds just the old successful listings and replays the saved projection without transient state', () => {
  const { session, request, tight, retry } = scenario()
  tight()
  session.toolReceipts[4]!.result = { denied: true }
  const original = structuredClone({ session, request })
  const next = retry()!
  expect(next?.request.maxOutputTokens).toBeGreaterThan(8192)
  expect(next.local?.receipt.compactedToolResults).toBe(2)
  const folded = next.request.messages.flatMap((m, i) =>
    m.role === 'tool' && m.content !== request.messages[i]!.content ? [JSON.parse(m.content).toolCallId] : [],
  )
  expect(folded).toEqual(['t0', 't3'])
  expect(next.request.messages.at(-1)).toEqual(request.messages.at(-1))
  expect({ session, request }).toEqual(original)
  expect(next.serialized).toBe(
    JSON.stringify({ ...request, messages: next.request.messages, maxOutputTokens: next.request.maxOutputTokens }),
  )
  session.compactions.push(codingProjection(session, next.local!, 'retry'))
  expect(codingHistory(session)).toEqual([...next.request.messages.slice(0, -1), session.transcript.at(-1)])
  expect(session.transcript).toEqual(original.session.transcript)
})

it('prices the existing history reader and restores it on resume without opening the rest of the menu', () => {
  const { provider, session, request, tight } = scenario()
  const reader = request.tools.pop()!
  const menu = { ...reader, function: { ...reader.function, name: 'load_tools' } }
  const status = { ...reader, function: { ...reader.function, name: 'repo_status' } }
  request.tools.push(menu)
  const catalog = [...request.tools, reader, status]
  expect(offeredTools(session, catalog)).toEqual(request.tools)
  const attempt = (tools: typeof catalog) =>
    recoverToolOutput(session, provider, request, planDelivery(session, [session], clock), tools)
  expect(attempt(catalog)?.request.tools).toEqual(request.tools)
  tight()
  expect(attempt(request.tools)).toBeUndefined()
  const expanded = attempt(catalog)!
  expect(expanded?.request.tools).toEqual([...request.tools, reader])
  expect(JSON.parse(expanded.serialized).tools).toEqual(expanded.request.tools)
  session.compactions.push(codingProjection(session, expanded.local!, 'pending'))
  expect(offeredTools(session, catalog)).toEqual(expanded.request.tools)
  expect(offeredTools(session, request.tools)).toEqual(request.tools)
})

it('fits the actual serialized body to both token and peak price limits', () => {
  const { session, request, retry } = scenario()
  const plan = planDelivery(session, [session], clock)
  plan.remainingTokens = 2 * (requestInputTokenBound(JSON.stringify(request)) + 12345)
  const next = retry(plan)!
  expect(next.request.maxOutputTokens).toBe(12344)
  expect(requestInputTokenBound(next.serialized) + next.request.maxOutputTokens!).toBe(plan.remainingTokens / 2)
  plan.remainingUsd = 0.001
  expect(retry(plan)).toBeUndefined()
})

it('requires a reversible reader, matched history and completed current read receipts to fold', () => {
  const { session, request, tight, retry } = scenario()
  tight()
  const reader = request.tools.pop()!
  expect(retry()).toBeUndefined()
  request.tools.push(reader)
  request.messages[0] = { role: 'user', content: 'changed' }
  expect(retry()).toBeUndefined()
  request.messages[0] = session.transcript[0]!
  session.toolReceipts[0]!.status = 'unknown'
  session.toolReceipts[3]!.error = 'failed'
  session.toolReceipts[4]!.objectiveVersion = 0
  expect(retry()).toBeUndefined()
})

it('keeps the ordinary limit for pending, incomplete or stale cost and time evidence', () => {
  const { session, retry } = scenario()
  const plan = planDelivery(session, [session], clock)
  for (const patch of [
    { pendingSettlement: true },
    { remainingTokens: null },
    { prices: null },
    { steps: 1 },
    { remainingUsd: null },
    { advice: { resource: 'time' as const, estimatedCalls: 1, instruction: '' } },
  ]) {
    expect(retry({ ...plan, ...patch })).toBeUndefined()
  }
  const a = session.attempts[0]!
  a.usage!.outputTokens = 8191
  expect(retry()).toBeUndefined()
  a.usage!.outputTokens = 8192
  session.objectiveVersion++
  expect(retry()).toBeUndefined()
})

it('declines growth that would push an otherwise fitting correction over the summary threshold', () => {
  const { provider, request, retry } = scenario()
  request.tools.pop()
  const tokens = codingRequestBudget(provider, request).tokens
  provider.resolveRequestPolicy = (r) => ({ ...policy(r), contextTokens: 16384 + 8000 + Math.ceil(tokens * 1.1) })
  expect(codingRequestBudget(provider, request).tokenPressure).toBe('normal')
  expect(codingRequestBudget(provider, { ...request, maxOutputTokens: 16384 }).tokenPressure).toBe('soft')
  expect(Boolean(retry())).toBe(false)
})

it('leaves the fallback intact on a limited provider, changed role or validation error', () => {
  const { provider, session, request, retry } = scenario()
  const control = provider.resolveRequestPolicy!
  provider.resolveRequestPolicy = (r) => ({
    ...control(r),
    dispatchRemaining: { bytes: 999999, calls: 1, previousBytes: 0 },
  })
  expect(retry()).toBeUndefined()
  provider.resolveRequestPolicy = (r) => ({
    ...control(r),
    dispatchRemaining: { bytes: 60000, calls: 3, previousBytes: 0 },
  })
  expect(retry()).toBeUndefined()
  provider.resolveRequestPolicy = (r) => ({ ...control(r), capability: 'compatible-unverified' })
  expect(retry()).toBeUndefined()
  provider.resolveRequestPolicy = (r) => control({ ...r, maxOutputTokens: 8192 })
  expect(retry()).toBeUndefined()
  provider.resolveRequestPolicy = control
  session.mode = 'fast'
  expect(retry()).toBeUndefined()
  session.mode = 'agent'
  const write = request.tools.shift()!
  expect(retry()).toBeUndefined()
  request.tools.push(write)
  provider.validateNativeRequest = () => {
    throw new Error('unsupported')
  }
  expect(retry()).toBeUndefined()
})

it.each(['DEVFLOW_STEP_RECOVERY_ENABLED', 'DEVFLOW_LONG_CONTENT_ENABLED'])('respects %s', (flag) => {
  vi.stubEnv(flag, '0')
  expect(scenario().retry()).toBeUndefined()
})

it('does not infer a cutoff from error text or accept a changed completed attempt', () => {
  const { session, retry } = scenario()
  session.toolReceipts = []
  session.transcript = session.transcript.slice(0, 1)
  const legacy = structuredClone(session)
  delete legacy.attempts[0]!.toolOutputTruncated
  expect(() => parseNativeCodingSession(legacy)).not.toThrow()
  expect(() =>
    updateNativeCodingSession(legacy, now, (draft) => {
      draft.attempts[0]!.toolOutputTruncated = true
    }),
  ).toThrow(/cutoff/)
  session.attempts[0]!.unbilledResponse = true
  expect(() => parseNativeCodingSession(session)).toThrow(/cutoff/)
  session.attempts = legacy.attempts
  expect(retry()).toBeUndefined()
})
