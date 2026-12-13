// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { ConversationExecutorError } from './conversation-executor'
import { withRelayUsage } from './conversation-relay-usage'
const context = { systemPrompt: '', userPrompt: '', purpose: 'conversation' as const }
describe('conversation relay attribution', () => {
  it('uses the exact sequence checkpoint even when two attempts share a timestamp', async () => {
    const usageAfter = vi.fn((n: number) => ({ inputTokens: 2, outputTokens: 4, budgetAttemptIds: ['seq-' + (n + 1)] }))
    const run = withRelayUsage(async () => ({ value: {}, usage: { totalTokens: 777, inputTokens: 700 } }), {
      checkpoint: () => 27,
      usageAfter,
    })
    const receipt = await run(context)
    expect(usageAfter).toHaveBeenCalledWith(27)
    expect(receipt.usage).toEqual({ inputTokens: 2, outputTokens: 4, budgetAttemptIds: ['seq-28'] })
  })
  it('preserves billed attempts in a failed response without another dispatch or double-counting', async () => {
    const provider = vi.fn(async () => {
      throw new ConversationExecutorError('无法读取本轮回复。', { inputTokens: 100 })
    })
    const usage = { inputTokens: 45, outputTokens: 18, budgetAttemptIds: ['first', 'second'] }
    const run = withRelayUsage(provider, { checkpoint: () => 0, usageAfter: () => usage })
    await expect(run(context)).rejects.toMatchObject({ message: '无法读取本轮回复。', usage })
    expect(provider).toHaveBeenCalledTimes(1)
  })
  it('preserves local errors if nothing reached the relay', async () => {
    const failure = Error('before request')
    const run = withRelayUsage(
      async () => {
        throw failure
      },
      { checkpoint: () => 0, usageAfter: () => undefined },
    )
    await expect(run(context)).rejects.toBe(failure)
  })
})
