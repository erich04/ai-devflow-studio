// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import type { CompactionProvenanceReceipt, PromptCacheBreakEvent } from '@ai-devflow/shared'
import { ContextEngineeringState, contextEngineeringState, NothingToCompact, triggerManualCompact } from './context-engineering-state'
import { nativeCacheDetector } from './prompt-cache-break-detector'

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
  const compact = { coding: vi.fn(async (): Promise<CompactionProvenanceReceipt | undefined> => undefined), conversation: vi.fn(async () => receipt) }
  const input = { sessionId: 'one' }
  await expect(triggerManualCompact({ ...input, target: 'coding' }, compact)).resolves.toMatchObject({ ok: false })
  expect(compact.conversation).not.toHaveBeenCalled()
  await expect(triggerManualCompact(input, compact)).resolves.toEqual({ ok: true, receipt })
  compact.coding.mockResolvedValueOnce(receipt)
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
