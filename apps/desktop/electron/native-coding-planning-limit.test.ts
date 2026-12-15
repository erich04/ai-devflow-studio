// @vitest-environment node
import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import {
  AgentProviderRequestError,
  resolveRequestPolicy,
  type AgentProvider,
  type NativeConversationRequest,
} from '@ai-devflow/shared'
import { codingHarnessFixture, codingToolReply } from './native-coding-test-fixture'

const provider = {
  id: 'deepseek',
  model: 'deepseek-flash',
  resolveRequestPolicy: (input) =>
    resolveRequestPolicy({
      model: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com',
      maxOutputTokens: Math.min(16_384, input.maxOutputTokens ?? 8_192),
    }),
} satisfies Partial<AgentProvider>

function capped(request: NativeConversationRequest) {
  return new AgentProviderRequestError({
    code: 'invalid_model_output',
    httpStatus: 200,
    deliveryState: 'response_received',
    billingState: 'confirmed',
    retryable: false,
    sanitizedCause: 'output_length',
    usage: { inputTokens: 3_600, outputTokens: request.maxOutputTokens!, cacheReadTokens: 640 },
  })
}

it('gives the last private draft room after two confirmed length stops and restores normal coding limits', async () => {
  const privateRequests: NativeConversationRequest[] = []
  const coding: NativeConversationRequest[] = []
  const fixture = await codingHarnessFixture(
    async (request) => {
      coding.push(request)
      return codingToolReply('review', 'propose_changeset', { summary: 'Review' })
    },
    undefined,
    provider,
    async (request) => {
      privateRequests.push(request)
      if (request.maxOutputTokens! < 12_000) throw capped(request)
      return codingToolReply('checks', 'submit_independent_checks', {
        checks: [
          {
            criterionId: 'objective',
            body: "const { value } = await import('./value.ts'); check(value === 2)",
          },
        ],
      })
    },
    { taskTokens: 1_000_000 },
  )
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    expect(privateRequests.map((r) => r.maxOutputTokens)).toEqual([8_192, 8_192, 16_384])
    const session = (await fixture.store.getNativeCodingSession('native-coding'))!
    expect(session.attempts.slice(0, 3).map((a) => a.capacity?.outputTokens)).toEqual([8_192, 8_192, 16_384])
    expect(new Set(privateRequests.map((r) => r.budgetAttemptId)).size).toBe(3)
    expect(session.independentVerification?.plans).toHaveLength(1)
    expect(coding[0]?.maxOutputTokens).toBe(8_192)
    expect(JSON.stringify(coding)).not.toContain('check(value === 2)')
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true })
  }
})

it('reports the real stop after the last output cutoff and never dispatches the partial plan', async () => {
  const limits: number[] = []
  let coding = 0
  const fixture = await codingHarnessFixture(
    async () => {
      coding++
      return codingToolReply('unexpected', 'propose_changeset', { summary: 'Review' })
    },
    undefined,
    provider,
    async (request) => {
      limits.push(request.maxOutputTokens!)
      throw capped(request)
    },
    { taskTokens: 1_000_000 },
  )
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    const session = (await fixture.store.getNativeCodingSession('native-coding'))!
    expect(session).toMatchObject({ status: 'paused', pauseReason: 'output_length' })
    expect(limits).toEqual([8_192, 8_192, 16_384])
    expect(session.attempts.map((a) => a.status)).toEqual(['completed', 'completed', 'completed'])
    expect(session.independentVerification?.plans).toEqual([])
    expect(session.toolReceipts).toEqual([])
    expect(coding).toBe(0)
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true })
  }
})
