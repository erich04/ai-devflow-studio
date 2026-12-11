import { expect, it } from 'vitest'
import { DEFAULT_CACHE_TTL_MS, DEFAULT_READ_THRESHOLDS, DEFAULT_TOOL_MESSAGE_BYTES, DEFAULT_TOOL_OFFLOAD_BYTES, type PromptCacheWireOptions } from './index'
import { createOpenAiCompatibleAgentProvider } from './agent-review'
import { parseOpenAiCompatibleProviderUsage } from './provider-usage'

it('publishes the cache and memory limits through the existing harness barrel', () => {
  expect(DEFAULT_CACHE_TTL_MS).toBe(300000)
  expect([DEFAULT_TOOL_OFFLOAD_BYTES, DEFAULT_TOOL_MESSAGE_BYTES]).toEqual([16384, 49152])
  expect(Object.values(DEFAULT_READ_THRESHOLDS).every(value => value === Infinity)).toBe(true)
  const cacheWire: PromptCacheWireOptions = { promptCacheKey: 'stable-key' }
  const provider = createOpenAiCompatibleAgentProvider({ model: 'm', apiKey: 'unused', cacheWire })
  expect(JSON.parse(provider.serializeNativeRequest!({ systemPrompt: 's', tools: [], messages: [] })).prompt_cache_key).toBe('stable-key')
})
it('counts Anthropic fresh, created and cached input once and preserves the creation count', () => {
  expect(parseOpenAiCompatibleProviderUsage({ input_tokens: 12, output_tokens: 2, cache_creation_input_tokens: 8, cache_read_input_tokens: 100 })).toMatchObject({
    inputTokens: 120, totalTokens: 122, cacheReadTokens: 100, cacheCreationTokens: 8, cacheMissTokens: 20,
  })
  expect(parseOpenAiCompatibleProviderUsage({ input_tokens: 120, output_tokens: 2, input_tokens_details: { cached_tokens: 100, cache_write_tokens: 8 } })).toMatchObject({
    inputTokens: 120, cacheReadTokens: 100, cacheMissTokens: 20, cacheCreationTokens: 8,
  })
  expect(() => parseOpenAiCompatibleProviderUsage({ cache_creation_input_tokens: -1 })).toThrow('invalid_usage')
})
