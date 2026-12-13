import { describe, expect, it } from 'vitest'
import { parseReviewBody, proposalReviewMessage } from './proposal-review-parser'

describe('standalone proposal review', () => {
  const a = { criterionId: 'A', status: 'missing', reason: 'x' }
  const b = { criterionId: 'B', status: 'contradiction', reason: 'y' }
  const encode = (...rows: unknown[]) => JSON.stringify({ coverageReview: rows })
  it.each([
    ['review_json', '{"SECRET"'],
    ['review_envelope', JSON.stringify({ coverageReview: [a, b], extra: 'SECRET' })],
    ['review_cardinality', encode(a)],
    ['review_item', encode(a, { ...b, approved: true })],
    ['review_unknown_id', encode(a, { ...b, criterionId: 'B ' })],
    ['review_duplicate_id', encode(a, a)],
    ['review_status', encode(a, { ...b, status: 'approve' })],
    ['review_reason', encode(a, { ...b, reason: ' '.repeat(25) })],
    ['review_reason', encode(a, { ...b, reason: 'x'.repeat(2001) })],
  ] as const)('classifies %s without returning raw input', (reason, raw) => {
    expect(parseReviewBody(raw, ['A', 'B'])).toEqual({ ok: false, reason })
    expect(proposalReviewMessage(reason)).toContain('原提案仍保留')
  })
  it('requires a valid unique set of source conditions and explicit JSON', () => {
    for (const ids of [[], ['A', 'A'], ['A', ' ']]) {
      expect(parseReviewBody(encode(a, b), ids)).toEqual({ ok: false, reason: 'review_cardinality' })
    }
    expect(parseReviewBody(null as unknown as string, ['A'])).toEqual({ ok: false, reason: 'review_json' })
    expect(proposalReviewMessage('__proto__')).toBeUndefined()
    expect(proposalReviewMessage('review_tool')).toContain('工具调用')
  })
  it('preserves a valid reordered review, including a maximum-length reason', () => {
    const c = { ...a, status: 'covered', reason: 'x'.repeat(2000) }
    expect(parseReviewBody(encode(b, c), ['A', 'B'])).toEqual({ ok: true, findings: [b, c] })
  })
})
