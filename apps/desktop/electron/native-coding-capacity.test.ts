// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { resolveRequestPolicy, type NativeConversationRequest } from '@ai-devflow/shared'
import { codingRequestBudget, assertCodingCapacity, validateCapacityEvidence } from './native-coding-capacity'
import { nativeRequestBudget } from './native-request-budget'

const request: NativeConversationRequest = {
  systemPrompt: 'Hi',
  messages: [{ role: 'user', content: 'test' }],
  tools: [],
}
const model = 'deepseek-flash'
const known = resolveRequestPolicy({ model, baseUrl: 'https://api.deepseek.com', thinking: { mode: 'disabled' } })
const provider = {
  id: 'local',
  model,
  serializeNativeRequest: (r: NativeConversationRequest) =>
    JSON.stringify({
      model,
      messages: [{ role: 'system', content: r.systemPrompt }, ...r.messages],
      tools: r.tools,
    }),
  resolveRequestPolicy: () => known,
}

describe('native coding admission', () => {
  it('applies resolved output, provider window, and versioned BPE only for a recognized policy', () => {
    const v41 = codingRequestBudget(provider, { ...request, maxOutputTokens: 65000 })
    expect(v41).toMatchObject({
      tokens: 7,
      contentTokens: 2,
      schemaTokens: 0,
      protocolTokens: 5,
      measurement: 'deepseek-v4.1-bpe-estimate',
      windowSource: 'deepseek-2026-10-10',
      windowTokens: 1048576,
      outputTokens: known.maxOutputTokens,
      safetyTokens: 8000,
      inputBudget: 1048576 - known.maxOutputTokens - 8000,
      payloadLimit: 4194304,
      payloadSource: 'client-guard',
    })
    expect(() => validateCapacityEvidence(v41)).not.toThrow()
    const v4 = codingRequestBudget({ ...provider, model: 'deepseek-v4-pro' }, request)
    expect(v4).toMatchObject({ tokens: 6, measurement: 'deepseek-v4-bpe-estimate' })
    const unverified = codingRequestBudget(
      { ...provider, resolveRequestPolicy: () => resolveRequestPolicy({ model, baseUrl: 'https://example.org' }) },
      request,
    )
    expect(unverified).toMatchObject({ windowSource: 'compatible-unverified', measurement: 'generic-estimate-v1' })
    expect(nativeRequestBudget(provider, request).estimator).toBe('deepseek-estimate-v1')
  })
  it('identifies absent configuration and malformed wire format without inventing a transport limit', () => {
    const fallback = codingRequestBudget({ id: 'custom', model }, request)
    expect(fallback).toMatchObject({
      measurement: 'generic-estimate-v1',
      windowSource: 'fallback',
      windowTokens: 128000,
      inputBudget: 111808,
      softThreshold: 89447,
      payloadLimit: null,
      payloadSource: 'unspecified',
    })
    const invalid = codingRequestBudget({ ...provider, serializeNativeRequest: () => '{"other":true}' }, request)
    expect(invalid).toMatchObject({ measurement: 'generic-estimate-v1', fallbackReason: 'meter-unavailable' })
    expect(JSON.stringify(fallback)).not.toContain('test')
  })
  it('defines an inclusive 80% soft threshold and exclusive hard limit on input tokens only', () => {
    const budget = (input: number) =>
      codingRequestBudget(
        {
          ...provider,
          resolveRequestPolicy: () => ({ ...known, contextTokens: known.maxOutputTokens + 8000 + input }),
        },
        request,
      )
    expect(budget(9).tokenPressure).toBe('normal')
    expect(budget(8).tokenPressure).toBe('soft')
    expect(budget(7).tokenPressure).toBe('soft')
    expect(() => assertCodingCapacity(budget(7))).not.toThrow()
    for (const size of [6, 0, -10]) {
      expect(budget(size).tokenPressure).toBe('hard')
      expect(() => assertCodingCapacity(budget(size))).toThrow(/token_window/)
    }
  })
  it('reports payload, shared task bytes, and exhausted calls independently of token pressure', () => {
    const budget = (bytes: number, calls: number, maxInputBytes: number) =>
      codingRequestBudget(
        {
          ...provider,
          resolveRequestPolicy: () => ({
            ...known,
            maxInputBytes,
            dispatchRemaining: { bytes, calls, previousBytes: 12 },
          }),
        },
        request,
      )
    const size = codingRequestBudget(provider, request).bytes
    const payload = budget(1e6, 18, size - 1)
    expect(payload).toMatchObject({ tokenPressure: 'normal', blockedBy: 'payload_bytes', payloadSource: 'configured' })
    expect(() => assertCodingCapacity(payload)).toThrow(/payload_bytes/)
    expect(budget(size - 1, 18, size).blockedBy).toBe('task_bytes')
    expect(budget(size, 0, size).blockedBy).toBe('task_calls')
    expect(budget(size, 1, size).blockedBy).toBeNull()
    expect(() => validateCapacityEvidence({ ...payload, tokens: -1 })).toThrow()
    expect(() => validateCapacityEvidence({ ...payload, blockedBy: null })).toThrow()
    const injected = { ...payload, prompt: 'must not cross IPC' }
    expect(() => validateCapacityEvidence(injected)).toThrow()
  })
})
