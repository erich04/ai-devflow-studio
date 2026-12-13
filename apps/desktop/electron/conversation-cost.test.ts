// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { conversationCost } from './conversation-cost'
import type { ConversationMessage } from './workbench-conversation-contract'

const call = (...ids: string[]): ConversationMessage => ({
  id: 'call',
  role: 'notice',
  text: '',
  createdAt: '',
  provider: { id: 'p', model: 'flash' },
  usage: { budgetAttemptIds: ids, totalTokens: 4340 },
})
const row = {
  sourceKind: 'model_call',
  sourceId: 'a',
  projectId: 'team',
  originalUserId: 'u',
  providerId: 'p',
  model: 'flash',
  status: 'settled',
  costUsd: 0.001554,
} as const
type Row = Parameters<typeof conversationCost>[1][number]
const quote = (messages: ConversationMessage[], rows: Row[]) => conversationCost({ messages }, rows, 'team', 'u')
describe('conversation settlement by authoritative call id', () => {
  it('counts each proxy attempt once and preserves free settlement', () => {
    expect(quote([call('a', 'b', 'a'), call('b')], [row, { ...row, sourceId: 'b', costUsd: 0.01 }])).toEqual({
      confirmed: 2,
      confirmedUsd: 0.011554,
      pending: 0,
      unlinked: 0,
    })
    expect(quote([call('a')], [{ ...row, costUsd: 0 }]).confirmedUsd).toBe(0)
  })
  it('does not infer settlement from equal tokens, another principal or prior reservations', () => {
    for (const wrong of [
      { projectId: 'q' },
      { providerId: 'x' },
      { model: 'new' },
      { originalUserId: 'other' },
      { sourceKind: 'legacy_usage' },
      { status: 'conflict' },
      { status: 'running' },
      { costUsd: null },
      { costUsd: -1 },
      { costUsd: NaN },
    ] as Partial<Row>[]) {
      expect(quote([call('a')], [{ ...row, ...wrong }])).toEqual({
        confirmed: 0,
        confirmedUsd: null,
        pending: 1,
        unlinked: 0,
      })
    }
    expect(quote([call('a')], [row, row]).confirmedUsd).toBeNull()
  })
  it('keeps incomplete and unlinked amounts distinct and ignores normal messages', () => {
    expect(quote([call('a', 'missing'), call(), { ...call('fake'), role: 'user' }], [row])).toEqual({
      confirmed: 1,
      confirmedUsd: row.costUsd,
      pending: 1,
      unlinked: 1,
    })
  })
})

it('refuses ambiguous status and keeps a missing relay attempt visible', () => {
  expect(quote([call('a')], [row, { ...row, status: 'conflict' }]).confirmedUsd).toBeNull()
  const m = call('a')
  m.usage!.missingUsageCount = 1
  expect(quote([m], [row])).toEqual({ confirmed: 1, confirmedUsd: 0.001554, pending: 0, unlinked: 1 })
})
