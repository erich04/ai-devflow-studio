// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import {
  createFakeAgentProvider,
  resolveRequestPolicy,
  type AgentProvider,
  type NativeConversationRequest,
} from '@ai-devflow/shared'
import { createNativeCodingSession } from '../native-coding-session'
import { codingRequestBudget } from './capacity'
import { planDelivery } from './delivery-budget'
import { expandedAuthorRequest } from './author-output'

const now = '2026-12-15T12:00:00.000Z'
const clock = { now, verified: true, steps: 12, milliseconds: 200_000 }
const request: NativeConversationRequest = {
  systemPrompt: 'Private author',
  messages: [],
  tools: [],
  maxOutputTokens: 8192,
}
const model = 'deepseek-flash'
const source = {
  objectiveVersion: 1,
  sourceDigest: 'a'.repeat(64),
  baselineDigest: 'b'.repeat(64),
  criteria: [],
}
const policy: NonNullable<AgentProvider['resolveRequestPolicy']> = (input) =>
  resolveRequestPolicy({ ...input, model, baseUrl: 'https://api.deepseek.com' })
function state() {
  const provider: AgentProvider = {
    ...createFakeAgentProvider(),
    model,
    id: 'deepseek',
    serializeNativeRequest: (r) => JSON.stringify(r),
    resolveRequestPolicy: policy,
  }
  const session = createNativeCodingSession({
    id: 'author',
    localProjectId: 'test',
    codingRunId: 'parent',
    workflowRunId: 'w',
    nodeId: 'n',
    objective: 'Fix accounting',
    providerId: provider.id,
    model,
    now,
  })
  session.taskBudget = {
    taskId: 'author',
    rootId: 'root',
    maxTokens: 1_000_000,
    maxCostUsd: 1,
    rootMaxTokens: 1_000_000,
    rootMaxCostUsd: 1,
  }
  const ids = ['first', 'second']
  session.attempts = ids.map((id, i) => ({
    id,
    operationKey: id,
    step: i + 1,
    status: 'completed',
    createdAt: now,
    completedAt: now,
    requestDigest: 'c'.repeat(64),
    objectiveVersion: 1,
    capacity: codingRequestBudget(provider, request),
    usage: { inputTokens: 3600, outputTokens: 8192 },
  }))
  const drafts = ids.map((attemptId) => ({
    attemptId,
    truncated: true as const,
    objectiveVersion: 1,
    sourceDigest: source.sourceDigest,
    feedback: 'cut off',
  }))
  session.independentVerification = { drafts, plans: [], humanInputs: [] }
  const coding = { ...request, systemPrompt: 'Developer prompt' }
  const expand = (scope = [session], steps = 12) =>
    expandedAuthorRequest(
      session,
      source,
      provider,
      request,
      planDelivery(session, scope, { ...clock, steps }),
      () => coding,
    )
  return { provider, session, drafts, coding, expand }
}

afterEach(() => vi.unstubAllEnvs())

it('requires two separately metered drafts for the same version and source', () => {
  const { expand, drafts } = state()
  expect(expand()?.maxOutputTokens).toBe(16384)
  drafts[0]!.attemptId = drafts[1]!.attemptId
  expect(expand()).toBeUndefined()
})

it('keeps the initial allowance when a sibling has an unsettled reservation', () => {
  const { session, expand } = state()
  const sibling = state().session
  sibling.id = 'another'
  sibling.taskBudget!.taskId = sibling.id
  sibling.attempts = [
    {
      ...sibling.attempts[0]!,
      id: 'peer',
      usage: { inputTokens: 10, outputTokens: 10, settlementStatus: 'pending' },
    },
  ]
  expect(expand([session, sibling])).toBeUndefined()
})

it('does not use old, unmetered or incomplete attempts as evidence for growth', () => {
  for (const change of [
    ({ drafts }: ReturnType<typeof state>) => {
      drafts[0]!.objectiveVersion++
    },
    ({ drafts }: ReturnType<typeof state>) => {
      drafts[1]!.sourceDigest = 'f'.repeat(64)
    },
    ({ drafts }: ReturnType<typeof state>) => {
      drafts.shift()
    },
    ({ session }: ReturnType<typeof state>) => {
      delete session.independentVerification!.drafts![1]!.truncated
    },
    ({ session }: ReturnType<typeof state>) => {
      session.attempts[1]!.usage!.outputTokens = 42
    },
    ({ session }: ReturnType<typeof state>) => {
      session.attempts[1]!.status = 'unknown'
    },
    ({ session }: ReturnType<typeof state>) => {
      session.attempts[0]!.usage!.usageCompleteness = 'partial'
    },
    ({ session }: ReturnType<typeof state>) => {
      delete session.attempts[0]!.usage
    },
    ({ session }: ReturnType<typeof state>) => {
      delete session.taskBudget
    },
    ({ session }: ReturnType<typeof state>) => {
      session.taskBudget!.maxCostUsd = 0.04
    },
    ({ session }: ReturnType<typeof state>) => {
      session.taskBudget!.rootMaxTokens = 50_000
    },
  ]) {
    const s = state()
    change(s)
    expect(s.expand(), change.toString()).toBeUndefined()
  }
})

it('respects rollout switches, output ceilings, available dispatches and the input window', () => {
  const { provider, expand } = state()
  const original = policy(request)
  for (const override of [
    { capability: 'compatible-unverified' as const },
    { outputTokenCap: 8192 },
    { thinking: { mode: 'disabled' as const, source: 'provider_configuration' as const } },
    { contextTokens: 22_000 },
    { dispatchRemaining: { calls: 1, bytes: 10000, previousBytes: 0 } },
    { dispatchRemaining: { calls: 3, bytes: 100, previousBytes: 0 } },
  ]) {
    provider.resolveRequestPolicy = (r) => ({ ...policy(r), ...override })
    expect(expand(), JSON.stringify(override)).toBeUndefined()
  }
  provider.resolveRequestPolicy = () => original
  expect(expand()).toBeUndefined()
  provider.resolveRequestPolicy = policy
  vi.stubEnv('DEVFLOW_STEP_RECOVERY_ENABLED', '0')
  expect(expand()).toBeUndefined()
  vi.stubEnv('DEVFLOW_STEP_RECOVERY_ENABLED', '1')
  vi.stubEnv('DEVFLOW_LONG_CONTENT_ENABLED', '0')
  expect(expand()).toBeUndefined()
})

it('serializes the amount accepted by the host instead of requesting the full doubling', () => {
  const { provider, expand } = state()
  provider.resolveRequestPolicy = (r) =>
    policy({ ...r, maxOutputTokens: Math.min(r.maxOutputTokens!, 10_000) })
  const result = expand()
  expect(result?.maxOutputTokens).toBe(10_000)
  expect(JSON.parse(result!.serialized).maxOutputTokens).toBe(10_000)
  expect(request.maxOutputTokens).toBe(8192)
})

it('prices the actual developer history separately and keeps it out of the private request', () => {
  const { session, coding, expand } = state()
  session.taskBudget!.maxCostUsd = 0.075
  const prompt = 'private-to-developer'
  coding.systemPrompt = prompt
  expect(expand()?.serialized).not.toContain(prompt)
  coding.messages = [{ role: 'user', content: 'x'.repeat(100_000) }]
  expect(expand()).toBeUndefined()
})

it('reserves exactly one more step without treating a short runway notice as a four-step minimum', () => {
  const { expand } = state()
  expect([1, 2, 3, 4].map((steps) => expand(undefined, steps)?.maxOutputTokens)).toEqual([
    undefined,
    16_384,
    16_384,
    16_384,
  ])
})

it('keeps the original request when the provider rejects the larger wire or the developer preview', () => {
  const { provider, expand } = state()
  const serialize = provider.serializeNativeRequest!
  for (const fail of ['private', 'developer']) {
    provider.serializeNativeRequest = (r) => {
      if (fail === 'private' ? r.maxOutputTokens! > 8192 : r.systemPrompt === 'Developer prompt')
        throw new Error('preview unavailable')
      return serialize(r)
    }
    expect(expand()).toBeUndefined()
    expect(request.maxOutputTokens).toBe(8192)
    expect(request.systemPrompt).toBe('Private author')
  }
})
