import { describe, expect, it } from 'vitest'
import { parseGatewayPolicy, parseGatewayRoute } from './model-gateway'

const policy = {
  orgId: 'org',
  providerId: 'deepseek',
  primaryModel: 'deepseek-flash',
  fallbackModel: 'deepseek-v4-pro',
  failureThreshold: 2,
  cooldownMs: 10000,
  timeoutMs: 3000,
  notSentRetries: 1,
}
describe('worker gateway configuration', () => {
  it('requires two distinct approved models of the same supported provider and bounded limits', () => {
    expect(parseGatewayPolicy(policy)).toEqual(policy)
    expect(
      parseGatewayPolicy({ ...policy, providerId: 'openai', primaryModel: 'gpt-4o-mini', fallbackModel: null }),
    ).toMatchObject({ fallbackModel: null })
    for (const patch of [
      { orgId: '' },
      { url: 'https://alternate' },
      { providerId: 'openai' },
      { primaryModel: 'custom' },
      { fallbackModel: 'deepseek-flash' },
      { fallbackModel: 'x' },
      { fallbackModel: 'sk-confidential' },
      { providerId: 'other' },
      { failureThreshold: 0 },
      { failureThreshold: 1.2 },
      { notSentRetries: 3 },
      { cooldownMs: 1 },
      { timeoutMs: 30001 },
    ]) {
      expect(() => parseGatewayPolicy({ ...policy, ...patch })).toThrow()
    }
  })
  it('fails closed on a malformed, foreign or unapproved admission even when marked accepted', () => {
    const route = {
      providerId: 'deepseek',
      model: 'deepseek-v4-pro',
      choice: 'fallback',
      probe: true,
      notSentRetries: 2,
      timeoutMs: 1000,
    }
    const parse = (v: unknown) => parseGatewayRoute(v, { providerId: 'deepseek', model: 'deepseek-flash' })
    expect(parse(route)).toEqual(route)
    for (const patch of [
      { providerId: 'openai' },
      { choice: 'primary' },
      { model: 'evil' },
      { probe: 'false' },
      { timeoutMs: Infinity },
      { notSentRetries: -1 },
      { headers: {} },
    ])
      expect(() => parse({ ...route, ...patch })).toThrow()
  })
})
