// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { createGovernedOpencodeProxy } from '../apps/desktop/electron/governed-opencode-proxy'
import { createEvaluationLedger, evaluationUsage } from './native-coding-live-support'

async function relayBudget(root: string, fetcher: typeof fetch) {
  const projectId = 'small-plan'
  const model = 'deepseek-flash'
  const ledger = await createEvaluationLedger({
    projectId, file: path.join(root, 'ledger.json'), maxCalls: 3, maxCostUsd: 0.18,
  })
  const proxy = await createGovernedOpencodeProxy({
    binding: { providerId: 'evaluation', modelId: model, baseUrl: 'https://api.deepseek.com',
      apiKey: 'fixture-only-key', fingerprint: 'evaluation' },
    projectId, governance: ledger, maxOutputTokens: 8192, fetcher,
  })
  return {
    ledger,
    async send(content: string) {
      const response = await fetch(proxy.binding.baseUrl + '/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + proxy.binding.apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({ model, max_completion_tokens: 12000, messages: [{ role: 'user', content }] }),
      })
      await response.text()
      return response.status
    },
    async close() {
      await proxy.close()
      ledger.close()
    },
  }
}

it('admits a small OpenCode request on a metered plan and blocks a larger follow-up before transport', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'relay-budget-'))
  const sent: string[] = []
  const relay = await relayBudget(root, async (_, init) => {
    sent.push(String(init?.body))
    return Response.json({
      model: 'deepseek-flash', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 58, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 58, completion_tokens: 4 },
    })
  })
  try {
    expect(await relay.send('请核对页面范围 🧭')).toBe(200)
    expect(sent).toHaveLength(1)
    expect(JSON.parse(sent[0]!)).toMatchObject({ max_tokens: 8192, stream: true, stream_options: { include_usage: true } })
    expect(relay.ledger.records()).toHaveLength(1)
    expect(relay.ledger.records()[0]).toMatchObject({
      quote: { boundBasis: 'deepseek-request-bytes-v1', inputTokens: Buffer.byteLength(sent[0]!) + 8192, maxOutputTokens: 8192 },
      settled: true,
    })
    expect(evaluationUsage(relay.ledger.records())).toMatchObject({ inputTokens: 58, outputTokens: 4, unknownCosts: 0 })

    expect(await relay.send('x'.repeat(1_000_000))).toBe(400)
    expect(sent).toHaveLength(1)
    expect(relay.ledger.records()).toHaveLength(1)
  } finally {
    await relay.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('retains unknown OpenCode costs across restart when either request alone fits the plan', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'relay-hold-'))
  let sends = 0
  const unavailable = async () => { sends++; return new Response(null, { status: 502 }) }
  const payload = 'x'.repeat(270_000)
  let relay = await relayBudget(root, unavailable)
  try {
    expect(await relay.send(payload)).toBe(400)
    expect(sends).toBe(1)
    const [original] = relay.ledger.records()
    expect(original?.costUsd).toBeNull()
    expect(original?.boundUsd).toBeGreaterThan(0.09)
    expect(original?.boundUsd).toBeLessThan(0.18)
    await relay.close()

    relay = await relayBudget(root, unavailable)
    expect(await relay.send('y'.repeat(payload.length))).toBe(400)
    expect(sends).toBe(1)
    expect(relay.ledger.records()).toEqual([original])
    expect(evaluationUsage(relay.ledger.records())).toMatchObject({ costUsd: null, unknownCosts: 1 })
  } finally {
    await relay.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('persists unknown reservations, rejects duplicate attempts after restart, and does not invent usage', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'eval-ledger-'))
  try {
    const input = { file: path.join(root, 'ledger.json'), projectId: 'p', maxCalls: 2, maxCostUsd: 10 }
    const quote = { id: 'attempt-1', projectId: 'p', providerId: 'deepseek', model: 'deepseek-flash', createdAt: '2026-10-11T12:00:00.000Z', inputTokens: 1048576, maxOutputTokens: 8192, boundBasis: 'deepseek-context-v1' as const, billingProvider: 'deepseek' as const }
    const first = await createEvaluationLedger(input)
    expect((await first.reserve(quote)).accepted).toBe(true)
    const restarted = await createEvaluationLedger(input)
    expect((await restarted.reserve(quote)).accepted).toBe(false)
    expect(evaluationUsage(restarted.records())).toMatchObject({ costUsd: null, inputTokens: null, unknownCosts: 1 })
    const settlement = { id: quote.id, projectId: 'p', state: 'not_sent' as const }
    await restarted.persist(settlement, { final: true }); await restarted.settle(settlement)
    expect(evaluationUsage(restarted.records()).costUsd).toBe(0)
    await expect(restarted.persist({ ...settlement, state: 'completed' }, { final: true })).rejects.toThrow('immutable')
  } finally { await rm(root, { recursive: true, force: true }) }
})
