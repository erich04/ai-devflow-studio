import { expect, it } from 'vitest'
import { estimateConversationQuestionCost } from './conversation-question-cost'

const fixture = { providerId: 'id', model: 'deepseek-flash', now: '2026-12-12T18:00:00.000Z' }
const provider = { id: fixture.providerId, model: fixture.model }
const usage = { usageCompleteness: 'final', billingProvider: 'deepseek', inputTokens: 400, outputTokens: 100 } as const
const start = { role: 'user', id: 'u' }
const end = { role: 'assistant' }
const notice = { role: 'notice', provider, attempt: { turnId: 'u', status: 'completed' }, usage }
const estimate = (...messages: Parameters<typeof estimateConversationQuestionCost>[0]['messages']) =>
  estimateConversationQuestionCost({ ...fixture, messages })
const legacy = estimate({ ...end, provider, usage })
it('sums every billed model notice for one completed question before taking the median', () => {
  expect(legacy).toBeGreaterThan(0)
  expect(estimate(start, notice, notice, end)).toBeCloseTo(legacy! * 2, 10)
  expect(estimate(start, notice, notice, { ...end, provider, usage })).toBeCloseTo(legacy! * 2, 10)
  expect(
    estimate(
      start,
      notice,
      notice,
      end,
      { role: 'user', id: 'v' },
      { ...notice, attempt: { turnId: 'v', status: 'completed' } },
      end,
    ),
  ).toBeCloseTo(legacy! * 1.5, 10)
})
it('skips incomplete, mixed, recovered and duplicate-billed turns without using partial subtotals', () => {
  expect(estimate(start, notice)).toBeNull()
  const linked = { ...notice, usage: { ...usage, budgetAttemptIds: ['a'] } }
  expect(estimate(start, linked, linked, end)).toBeNull()
  for (const invalid of [
    { ...notice, provider: { id: 'another', model: provider.model } },
    { ...notice, provider: { ...provider, model: 'deepseek-v4-pro' } },
    { ...notice, attempt: { turnId: 'other', status: 'completed' } },
    { ...notice, attempt: { turnId: 'u', status: 'failed' } },
    { ...notice, usage: { ...usage, missingUsageCount: 1 } },
    { ...notice, usage: { ...usage, inputTokens: -1 } },
    { ...notice, usage: { ...usage, usageCompleteness: 'partial' as const } },
    { role: 'notice', provider },
  ])
    expect(estimate(start, notice, invalid, end)).toBeNull()
})
it('limits legacy samples, preserves zero and excludes known model mismatches', () => {
  expect(estimate({ ...end, provider: { id: 'id', model: 'other' }, usage })).toBeNull()
  const zero = { ...end, provider, usage: { ...usage, inputTokens: 0, outputTokens: 0 } }
  expect(estimate(zero)).toBe(0)
  expect(estimate(...Array(8).fill(zero), ...Array(3).fill({ ...end, provider, usage }))).toBe(legacy)
})
