// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { createGovernedOpencodeProxy } from '../apps/desktop/electron/governed-opencode-proxy'
import { createEvaluationLedger, evaluationUsage } from './native-coding-live-support'

it('admits a small OpenCode request on a metered plan and still blocks a larger follow-up before transport', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'relay-budget-'))
  const projectId = 'small-plan'
  try {
    const ledger = await createEvaluationLedger({
      projectId, file: path.join(root, 'ledger.json'), maxCalls: 3, maxCostUsd: 0.18,
    })
    const model = 'deepseek-flash'
    const sent: string[] = []
    const proxy = await createGovernedOpencodeProxy({
      binding: { providerId: 'evaluation', modelId: model, baseUrl: 'https://api.deepseek.com',
        apiKey: 'fixture-only-key', fingerprint: 'evaluation' },
      projectId, governance: ledger, maxOutputTokens: 8192,
      fetcher: async (_, init) => {
        sent.push(String(init?.body))
        return Response.json({
          model, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 58, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 58, completion_tokens: 4 },
        })
      },
    })
    try {
      const send = (content: string) => fetch(proxy.binding.baseUrl + '/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + proxy.binding.apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({ model, max_completion_tokens: 12000, messages: [{ role: 'user', content }] }),
      })
      const accepted = await send('请核对页面范围 🧭')
      expect(accepted.status).toBe(200)
      await accepted.text()
      expect(sent).toHaveLength(1)
      expect(JSON.parse(sent[0]!)).toMatchObject({ max_tokens: 8192, stream: true, stream_options: { include_usage: true } })
      expect(ledger.records()).toHaveLength(1)
      expect(ledger.records()[0]).toMatchObject({
        quote: { boundBasis: 'deepseek-request-bytes-v1', inputTokens: Buffer.byteLength(sent[0]!) + 8192, maxOutputTokens: 8192 },
        settled: true,
      })
      expect(evaluationUsage(ledger.records())).toMatchObject({ inputTokens: 58, outputTokens: 4, unknownCosts: 0 })

      const blocked = await send('x'.repeat(1_000_000))
      expect(blocked.status).toBe(400)
      await blocked.text()
      expect(sent).toHaveLength(1)
      expect(ledger.records()).toHaveLength(1)
    } finally {
      await proxy.close()
      ledger.close()
    }
  } finally {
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
