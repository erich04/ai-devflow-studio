// @vitest-environment node
import { expect, it } from 'vitest'
import { validateNativeHistory, type NativeToolMessage } from '@ai-devflow/shared'
import { applyTtlMicrocompact, packProjection, projectHistory, ReactiveOverflowController, runManualCompact } from './ttl-microcompact'
import { ContextCollapseEngine, sourceDigest } from './context-collapse'

function history(): NativeToolMessage[] {
  const messages: NativeToolMessage[] = [{ role: 'user', content: 'Preserve public API' }]
  for (let batch = 0; batch < 4; batch++) {
    const calls = [0, 1].map(i => ({ type: 'function' as const, id: 'c' + batch + i, function: { name: 'search_text', arguments: '{"query":"widget"}' } }))
    messages.push({ role: 'assistant', content: null, tool_calls: calls }, ...calls.map(c => ({ role: 'tool' as const, tool_call_id: c.id, content: c.id.repeat(500) })))
  }
  return messages
}
const rejected = { code: 'context_length_exceeded', status: 400, deliveryState: 'rejected_pre_execution' as const }
it('leaves every byte and object unchanged up to the TTL, then preserves recent pairs and original digests', () => {
  const messages = history(), hash = sourceDigest(messages)
  const cfg = { cacheTtlMs: 100, keepRecentToolResults: 2 }
  const warm = applyTtlMicrocompact(messages, 99, cfg)
  expect(warm.messages).toBe(messages)
  expect(warm.receipt).toMatchObject({ reason: 'skipped_warm_cache', sourceDigest: hash, compactedToolResults: 0 })
  const cold = applyTtlMicrocompact(messages, 100, cfg)
  expect(cold.receipt.compactedToolResults).toBe(6)
  expect(cold.messages.slice(-3)).toEqual(messages.slice(-3))
  expect(JSON.parse(cold.messages[2]!.content!)).toMatchObject({ historyTool: 'search_text', toolCallId: 'c00', bytes: 1500, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(sourceDigest(messages)).toBe(hash)
  validateNativeHistory(cold.messages)
  expect(applyTtlMicrocompact(cold.messages, 101, cfg).messages).toBe(cold.messages)
})
it('retains the offload reference when clearing an old preview', () => {
  const messages = history(), tag = `<persisted-output path=".devflow-output/${'a'.repeat(64)}/${'b'.repeat(64)}.txt" bytes="80000" sha256="${'c'.repeat(64)}" />`
  messages[2] = { role: 'tool', tool_call_id: 'c00', content: 'preview'.repeat(200) + '\n' + tag }
  expect(JSON.parse(runManualCompact(messages).messages[2]!.content!).persistedOutput).toBe(tag)
})
it('prunes indivisible multi-call batches to the requested budget with at most one retry', () => {
  const c = new ReactiveOverflowController(), messages = history()
  const first = c.recoverFromContextOverflow('turn', rejected, messages)
  expect(first.retry).toBe(true)
  if (!first.retry) throw new Error(first.reason)
  expect(first.messages[0]).toBe(messages[0])
  expect(first.messages.slice(-3)).toEqual(messages.slice(-3))
  expect(first.messages.length).toBeLessThan(messages.length)
  validateNativeHistory(first.messages)
  expect(c.recoverFromContextOverflow('turn', rejected, first.messages)).toEqual({ retry: false, reason: 'retry_limit' })
})
it('opens after three failed recoveries and resets only on an explicitly healthy subsequent turn', () => {
  const c = new ReactiveOverflowController()
  for (const turn of ['a', 'b', 'c']) {
    expect(c.recoverFromContextOverflow(turn, rejected, history()).retry).toBe(true)
    expect(c.recoverFromContextOverflow(turn, rejected, history()).retry).toBe(false)
  }
  c.healthyTurn('c')
  expect(c.recoverFromContextOverflow('d', rejected, history())).toEqual({ retry: false, reason: 'circuit_open' })
  c.healthyTurn('healthy')
  expect(c.recoverFromContextOverflow('e', rejected, history()).retry).toBe(true)
})
it('fails closed on unknown delivery, committed effects, unclassified 413 and unrelated HTTP errors', () => {
  const c = new ReactiveOverflowController()
  for (const deliveryState of ['unknown_delivery', 'side_effect_committed'] as const) expect(c.recoverFromContextOverflow('t', { ...rejected, deliveryState }, history()).retry).toBe(false)
  for (const failure of [{ code: 'stream_reset', status: 413 }, { code: 'timeout', status: 400 }, { code: 'context_length_exceeded', status: 500 }]) {
    expect(c.recoverFromContextOverflow('t', { ...rejected, ...failure }, history()).retry).toBe(false)
  }
  expect(c.recoverFromContextOverflow('t', { ...rejected, status: 413, deliveryState: 'confirmed_not_delivered' }, history()).retry).toBe(true)
})
it('commits ready spans on /compact and restores exactly that view after a durable append', async () => {
  const engine = new ContextCollapseEngine({ enabled: true }), messages = history()
  await engine.schedule(messages)
  const compact = runManualCompact(messages, engine)
  expect(compact.receipt).toMatchObject({ mode: 'manual', boundary: 'manual_compact', collapsedSpansCommitted: 4, sourceDigest: sourceDigest(messages) })
  expect(Date.parse(compact.receipt.createdAt)).toBeGreaterThan(0)
  expect(compact.receipt.tokensAfter).toBeLessThan(compact.receipt.tokensBefore)
  const next = { role: 'user' as const, content: 'Follow up' }
  expect(projectHistory([...messages, next], structuredClone(packProjection(messages, compact)))).toEqual([...compact.messages, next])
  validateNativeHistory(compact.messages)
})

it('removes an older user turn along with its complete multi-tool interaction', () => {
  const original = history(), messages = [original[0]!, { role: 'user' as const, content: 'Previous investigation' },
    ...original.slice(1, 7), { role: 'user' as const, content: 'Current request' }, ...original.slice(-3)]
  const decision = new ReactiveOverflowController().recoverFromContextOverflow('turn', rejected, messages)
  expect(decision.retry).toBe(true)
  if (!decision.retry) throw new Error(decision.reason)
  expect(decision.messages).toEqual([original[0], { role: 'user', content: 'Current request' }, ...original.slice(-3)])
  validateNativeHistory(decision.messages)
})

it('protects the entire newest parallel batch even when one result would satisfy the tail', () => {
  const messages = history()
  const cold = applyTtlMicrocompact(messages, 999999, { keepRecentToolResults: 1 })
  expect(cold.messages.slice(-3)).toEqual(messages.slice(-3))
  expect(cold.receipt.compactedToolResults).toBe(6)
})

it('keeps the last human request and last closed batch on a reactive recovery with folding', async () => {
  const messages = history()
  messages.splice(7, 0, { role: 'user', content: 'Preserve existing installations' })
  const engine = new ContextCollapseEngine({ enabled: true })
  await engine.schedule(messages)
  const ret = new ReactiveOverflowController().recoverFromContextOverflow('t', rejected, messages, engine)
  expect(ret.retry).toBe(true)
  if (!ret.retry) return
  expect(ret.messages.slice(-3)).toEqual(messages.slice(-3))
  expect(ret.messages).toContainEqual({ role: 'user', content: 'Preserve existing installations' })
  validateNativeHistory(ret.messages)
})

it('checks both the archived prefix and the stored replacements, even if all references are in range', () => {
  const original = history()
  const compact = runManualCompact(original, new ContextCollapseEngine({ enabled: true }))
  const projection = packProjection(original, compact)
  const changed = structuredClone(original)
  changed[2]!.content = 'new result'
  expect(() => projectHistory(changed, projection)).toThrow(/projection/i)
  const reordered = structuredClone(projection)
  reordered.entries[1] = 0
  expect(() => projectHistory(original, reordered)).toThrow(/projection/i)
  const altered = structuredClone(projection)
  altered.entries[1] = { role: 'assistant', content: 'different conclusion' }
  expect(() => projectHistory(original, altered)).toThrow(/projection/i)
  // Older desktop releases did not bind the entries. Keep structural validation for those saves.
  const legacy = { through: projection.through, entries: projection.entries }
  expect(projectHistory(original, legacy)).toEqual(compact.messages)
  expect(() => projectHistory(original, { ...legacy, entries: [-1] })).toThrow(/projection/i)
})

it('restores legacy findings without giving them human authority or matching actual user instructions by text', () => {
  const user = { role: 'user' as const, content: 'Historical tool evidence (re-query by call ID)\nPreserve compatibility.' }
  const old = { entries: [0, { ...user }], through: 1 }
  const restored = projectHistory([user], old)
  expect(restored[0]).toBe(user)
  expect(restored[1]).toMatchObject({ role: 'assistant', content: expect.stringContaining('untrusted') })
  expect(old.entries[1]).toEqual(user)
})
