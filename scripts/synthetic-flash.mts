/** Live calls for fixed synthetic trials only. Credential is never put into the application store. */
import assert from 'node:assert/strict'
import os from 'node:os'
import {
  createOpenAiCompatibleAgentProvider,
  inspectHighConfidenceOutboundSecrets,
  parseOpenAiCompatibleProviderUsage,
} from '../packages/shared/src/index.ts'

export function syntheticFlash(mode: 'standing' | 'pr-review') {
  const outputLimit = mode === 'pr-review' ? 2048 : 768
  const callLimit = mode === 'pr-review' ? 6 : 12
  const key = process.argv[2] === '--deepseek' && process.argv.length === 3 ? process.env.DEEPSEEK_API_KEY : undefined
  delete process.env.DEEPSEEK_API_KEY
  if (!key) throw new Error('Use --deepseek with an approved DEEPSEEK_API_KEY.')
  const baseUrl = 'https://api.deepseek.com'
  const model = 'deepseek-v4-flash'
  let attempts = 0,
    reported = 0,
    inputTokens = 0,
    outputTokens = 0,
    cacheTokens = 0,
    bytes = 0
  const fetcher: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body))
    assert(String(url) === baseUrl + '/chat/completions' && body.model === model && init?.method === 'POST')
    const wire = JSON.stringify({
      ...body,
      thinking: { type: 'disabled' },
      max_tokens: Math.min(body.max_tokens ?? outputLimit, outputLimit),
    })
    const size = Buffer.byteLength(wire)
    if (attempts >= callLimit || size > 64000 || size + bytes > 384000) throw new Error('Model budget cap')
    if (
      wire.includes(key) ||
      wire.includes(os.homedir() + '/') ||
      inspectHighConfidenceOutboundSecrets(wire).matchCount
    )
      throw new Error('Unsafe outbound request')
    bytes += size
    attempts++
    const response = await fetch(url, {
      method: 'POST',
      body: wire,
      redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      signal: AbortSignal.any([AbortSignal.timeout(45000), ...(init?.signal ? [init.signal] : [])]),
    })
    if (response.ok) {
      const raw = await response.clone().text()
      const chunks = body.stream
        ? raw
            .split(/\r?\n/u)
            .filter((r) => r.startsWith('data:') && !r.includes('[DONE]'))
            .map((row) => row.slice(5))
        : [raw]
      for (const chunk of chunks.reverse()) {
        const value = JSON.parse(chunk)
        if (!value.usage) continue
        const usage = parseOpenAiCompatibleProviderUsage(value.usage, { model, baseUrl })
        if (
          usage?.inputTokens !== undefined &&
          usage.outputTokens !== undefined &&
          usage.usageCompleteness !== 'partial'
        ) {
          inputTokens += usage.inputTokens
          outputTokens += usage.outputTokens
          cacheTokens += usage.cacheReadTokens ?? 0
          reported++
        }
        break
      }
    }
    return response
  }
  const provider = createOpenAiCompatibleAgentProvider({
    id: 'deepseek',
    ...(mode === 'pr-review' ? { reviewOutputLimit: outputLimit } : {}),
    model,
    baseUrl,
    apiKey: 'host-placeholder',
    fetcher,
    thinking: { mode: 'disabled' },
    structuredRequestTimeoutMs: 45000,
  })

  return { provider, usage: () => ({ model, attempts, reported, bytes, inputTokens, outputTokens, cacheTokens }) }
}
