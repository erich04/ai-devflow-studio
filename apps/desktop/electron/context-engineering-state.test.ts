// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import type { CompactionProvenanceReceipt, PromptCacheBreakEvent } from '@ai-devflow/shared'
import { ContextEngineeringState, contextEngineeringState, NothingToCompact, triggerManualCompact } from './context-engineering-state'
import { nativeCacheDetector } from './prompt-cache-break-detector'
import { resolveSessionAuthority } from './coding-permission-authority'

const receipt: CompactionProvenanceReceipt = {
  mode: 'manual', boundary: 'manual_compact', reason: 'closed_tool_history', tokensBefore: 900,
  tokensAfter: 100, collapsedSpansCommitted: 1, compactedToolResults: 2, createdAt: '2026-01-01T00:00:00Z', sourceDigest: 'a'.repeat(64),
  collapse: { committedSpans: 1, skippedStaleSpans: 0, tokensSaved: 800, latencyMs: 1 },
}
const event: PromptCacheBreakEvent = { sourceDigest: 'b'.repeat(64), cause: 'tool:search_text', previousCacheReadTokens: 9000, cacheReadTokens: 6000, drop: 3000, timestampMs: 123 }
afterEach(() => vi.unstubAllEnvs())

it.each([undefined, '', '0', 'true', '1'])('uses only literal 1 for the initial setting (%s) and allows a live override', value => {
  vi.stubEnv('DEVFLOW_CONTEXT_COLLAPSE_ENABLED', value)
  const state = new ContextEngineeringState()
  expect(state.snapshot().contextCollapseEnabled).toBe(value === '1')
  expect(state.setContextCollapseEnabled(value !== '1')).toEqual({ contextCollapseEnabled: value !== '1' })
  expect(state.contextCollapseEnabled).toBe(value !== '1')
})

it('retains only the most recent 50 per stream, independent of producer and reader mutations', () => {
  const state = new ContextEngineeringState()
  const item = structuredClone(receipt)
  for (let i = 0; i < 52; i++) {
    item.tokensBefore = i
    state.recordReceipt(item)
    state.recordCacheBreak({ ...event, timestampMs: i })
  }
  item.collapse!.tokensSaved = 0
  const first = state.snapshot()
  const order = Array.from({ length: 50 }, (_, i) => 51 - i)
  expect(first.recentReceipts.map(r => r.tokensBefore)).toEqual(order)
  expect(first.recentCacheBreaks.map(e => e.timestampMs)).toEqual(order)
  first.recentCacheBreaks.pop()
  first.recentReceipts[0]!.collapse!.tokensSaved = 42
  expect(state.snapshot().recentCacheBreaks).toHaveLength(50)
  expect(state.snapshot().recentReceipts[0]?.collapse?.tokensSaved).toBe(800)
})

it('allows only cache metadata and sanitizes malformed tool names and source digests', () => {
  const state = new ContextEngineeringState()
  const extended = { ...event, prompt: 'private prompt', rawMessages: ['private text'] }
  state.recordCacheBreak(extended)
  state.recordCacheBreak({ ...event, cause: 'tool:private text' })
  state.recordCacheBreak({ ...event, sourceDigest: 'private source' })
  expect(state.snapshot().recentCacheBreaks).toEqual([{ ...event, cause: 'tool:unknown' }, event])
})

it('projects stored and returned receipts onto the same scalar allowlist', async () => {
  const extended = { ...receipt, prompt: 'sensitive text', collapse: { ...receipt.collapse!, messages: ['sensitive text'], pinnedSourceLines: 1, latencyMs: 0.25 } }
  const safe = { ...receipt, collapse: { ...receipt.collapse!, pinnedSourceLines: 1, latencyMs: 0.25 } }
  const state = new ContextEngineeringState()
  state.recordReceipt(extended)
  expect(state.snapshot().recentReceipts).toEqual([safe])
  const handlers = { getSessionProjectId: async () => 'project', authorizeProject: async () => {},
    coding: async () => extended, conversation: async () => extended }
  await expect(triggerManualCompact({ sessionId: 'id' }, handlers)).resolves.toEqual({ ok: true, receipt: safe })
  const result = await triggerManualCompact({ sessionId: 'id' }, { ...handlers, coding: async () => ({ ...extended, reason: 'sensitive text' }) })
  expect(result.ok).toBe(false)
  expect(JSON.stringify(result)).not.toContain('sensitive')
})

it.each([
  { mode: 'other' }, { boundary: 'other' }, { sourceDigest: 'g'.repeat(64) }, { sourceDigest: 'a'.repeat(63) },
  { reason: 'sensitive' }, { reason: 'sensitive text' }, { reason: 'a'.repeat(1024) },
  { createdAt: '2026-02-30T12:00:00Z' }, { createdAt: '2026-01-01' }, { createdAt: 'sensitive text' },
  { tokensBefore: -1 }, { tokensAfter: 1.5 }, { compactedToolResults: Number.MAX_SAFE_INTEGER + 1 }, { collapsedSpansCommitted: '2' },
  { collapse: { ...receipt.collapse, pinnedSourceLines: 2 } }, { collapse: { ...receipt.collapse, committedSpans: 6, pinnedSourceLines: 5 } },
  { collapse: null }, { collapse: { ...receipt.collapse, committedSpans: -1 } }, { collapse: { ...receipt.collapse, skippedStaleSpans: Infinity } },
  { collapse: { ...receipt.collapse, tokensSaved: 0.5 } }, { collapse: { ...receipt.collapse, latencyMs: NaN } },
])('drops malformed receipt metadata %j', invalid => {
  const state = new ContextEngineeringState()
  state.recordReceipt({ ...receipt, ...invalid })
  expect(state.snapshot().recentReceipts).toEqual([])
})

it.each(['microcompact', 'ttl_microcompact'])('retains %s with the shared TTL receipt mode', mode => {
  const state = new ContextEngineeringState()
  state.recordReceipt({ ...receipt, mode, boundary: 'cold_ttl' })
  expect(state.snapshot().recentReceipts).toEqual([{ ...receipt, mode: 'ttl_microcompact', boundary: 'cold_ttl' }])
})

it('records the alert emitted by the native detector without retaining the request or its source', () => {
  const source = 'private source'
  const input = { model: 'private model', system: 'private prompt', tools: [], prefixMessages: ['private message'] }
  nativeCacheDetector.evaluatePostCall(source, nativeCacheDetector.recordPreCall(source, input), 10000)
  const alert = nativeCacheDetector.evaluatePostCall(source, nativeCacheDetector.recordPreCall(source, { ...input, system: 'private change' }), 6000)
  expect(contextEngineeringState.snapshot().recentCacheBreaks[0]).toEqual(alert)
  expect(alert?.cause).toBe('system')
  expect(JSON.stringify(alert)).not.toContain('private')
})

it('routes only to the specified session type, and falls back only for an unknown ID', async () => {
  const compact = { getSessionProjectId: vi.fn(async (target: 'coding' | 'conversation') => target === 'coding' ? undefined : 'project'),
    authorizeProject: vi.fn(async () => {}), coding: vi.fn(async () => receipt), conversation: vi.fn(async () => receipt) }
  const input = { sessionId: 'one' }
  await expect(triggerManualCompact({ ...input, target: 'coding' }, compact)).resolves.toMatchObject({ ok: false })
  expect(compact.conversation).not.toHaveBeenCalled()
  await expect(triggerManualCompact(input, compact)).resolves.toEqual({ ok: true, receipt })
  compact.getSessionProjectId.mockResolvedValue('project')
  await expect(triggerManualCompact(input, compact)).resolves.toEqual({ ok: true, receipt })
  expect(compact.conversation).toHaveBeenCalledTimes(1)
  compact.coding.mockRejectedValueOnce(new Error('private provider error'))
  const failure = await triggerManualCompact(input, compact)
  expect(failure.ok).toBe(false)
  expect(JSON.stringify(failure)).not.toContain('private')
  expect(compact.conversation).toHaveBeenCalledTimes(1)
  compact.conversation.mockRejectedValueOnce(new NothingToCompact())
  await expect(triggerManualCompact({ ...input, target: 'conversation' }, compact)).resolves.toEqual({ ok: false, error: new NothingToCompact().message })
})

it.each(['coding', 'conversation'] as const)('checks pairing and project before the %s operation', async target => {
  const pairing = { localProjectId: 'bound', projectId: 'remote', userId: 'actor', tokenId: 'token', organizationId: 'org',
    role: 'lead' as const, authAccountId: 'account', createdAt: receipt.createdAt, projectMemberships: [{ projectId: 'remote', userId: 'actor', role: 'lead' as const }] }
  const events: string[] = []
  const operation = vi.fn(async () => { events.push('compact'); return receipt })
  const getSessionProjectId = vi.fn(async () => 'bound')
  const invoke = (candidate: Parameters<typeof resolveSessionAuthority>[1]) => triggerManualCompact({ sessionId: 'id', target }, {
    getSessionProjectId, authorizeProject: async projectId => { events.push('authorize'); resolveSessionAuthority(projectId, candidate) },
    coding: operation, conversation: operation,
  })
  for (const denied of [null, { ...pairing, localProjectId: 'other' }, { ...pairing, projectMemberships: [] }, { ...pairing, expiresAt: '2000-01-01T00:00:00Z' }]) {
    await expect(invoke(denied)).resolves.toMatchObject({ ok: false })
    expect(events.splice(0)).toEqual(['authorize'])
  }
  await expect(invoke(pairing)).resolves.toEqual({ ok: true, receipt })
  expect(events).toEqual(['authorize', 'compact'])
  expect(operation).toHaveBeenCalledExactlyOnceWith('id', 'bound')
  expect(getSessionProjectId).toHaveBeenCalledWith(target, 'id')
})

it('allows a summary limit recovery receipt but never forwards a partial reply', () => {
  const state = new ContextEngineeringState()
  const fallback = { ...receipt, mode: 'collapse', boundary: 'window_threshold', reason: 'summary_output_limit' }
  state.recordReceipt({ ...fallback, partial: 'sensitive' })
  state.recordReceipt({ ...fallback, reason: 'sensitive' })
  expect(state.snapshot().recentReceipts).toEqual([fallback])
})
