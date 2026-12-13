import assert from 'node:assert/strict'
import os from 'node:os'
import {
  createOpenAiCompatibleAgentProvider,
  settleCodingRuntimeCost,
  inspectHighConfidenceOutboundSecrets,
  parseOpenAiCompatibleProviderUsage,
  type NativeConversationRequest,
} from '../../packages/shared/src/index.ts'
import { codingDigest } from '../../apps/desktop/electron/coding-candidate-workspace.ts'
import { checkTrialDispatch, issueLimits, trialNativeProvider } from '../harness-trial-budget.mts'

const model = 'deepseek-flash'
const baseUrl = 'https://api.deepseek.com'
export const totals = () => ({
  calls: 0,
  reported: 0,
  bytes: 0,
  input: 0,
  output: 0,
  cached: 0,
  estimatedUsd: 0 as number | null,
})
export type Spend = ReturnType<typeof totals>
export type Stage = 'author' | 'review' | 'repair' | 'self'

/** One serial job per temporary workspace. Never hand a credential to the fixture,
 * the coding tools, a child task, a Docker command or the output ledger. */
export function peerProvider(key: string | undefined, profile: 'collaboration' | 'handoff' = 'collaboration') {
  const stats = { author: totals(), review: totals(), repair: totals(), self: totals() }
  const protocol: { stage: Stage; issue: string }[] = []
  let stage: Stage = 'author',
    calls = 0,
    requestBytes = 0,
    previousBytes = 0,
    approvedWire: string | undefined
  const fetcher: typeof fetch = async (url, init) => {
    if (!key || String(url) !== baseUrl + '/chat/completions') throw new Error('No paid authority')
    const body = JSON.parse(String(init?.body))
    const wire = JSON.stringify({ ...body, thinking: { type: 'disabled' } })
    const size = Buffer.byteLength(wire)
    const row = stats[stage]
    const deny =
      body.model !== model ||
      body.max_tokens < 1 ||
      body.max_tokens > issueLimits.output ||
      codingDigest(wire) !== approvedWire ||
      size > issueLimits.perRequest ||
      requestBytes + size > issueLimits.bytes ||
      calls >= issueLimits.calls ||
      (stage === 'review' && row.calls >= 8) ||
      wire.includes(key) ||
      wire.includes(os.homedir() + '/') ||
      inspectHighConfidenceOutboundSecrets(wire).matchCount
    checkTrialDispatch(deny ? 'peer-trial-guard' : '')
    row.calls++
    calls++
    previousBytes = size
    requestBytes += size
    row.bytes += size
    try {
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
              .filter((line) => line.startsWith('data:') && !line.includes('[DONE]'))
              .map((s) => s.slice(5))
          : [raw]
        // Record only protocol categories, never content, ids or arguments.
        const declared = new Set(body.tools?.map((t: { function: { name: string } }) => t.function.name))
        const used = new Set(
          body.messages.flatMap((m: { tool_calls?: Array<{ id: string }> }) => m.tool_calls?.map((c) => c.id) ?? []),
        )
        for (const chunk of chunks) {
          let parsed
          try {
            parsed = JSON.parse(chunk)
          } catch {
            continue
          }
          const data = parsed?.choices?.[0]
          if (data?.finish_reason === 'length') protocol.push({ stage, issue: 'output_length' })
          for (const call of data?.message?.tool_calls ?? data?.delta?.tool_calls ?? []) {
            const name = call?.function?.name
            if (name && !declared.has(name))
              protocol.push({
                stage,
                issue:
                  'not_offered:' +
                  ([
                    'run_command',
                    'read_command',
                    'run_test_plan',
                    'propose_changeset',
                    'read_file',
                    'delegate_task',
                    'write_file',
                    'report_blocked',
                    'read_source',
                    'apply_patch',
                    'inspect_diff',
                  ].includes(name)
                    ? name
                    : 'other'),
              })
            if (call?.id) {
              if (used.has(call.id)) protocol.push({ stage, issue: 'duplicate_id' })
              if (!/^[a-zA-Z0-9_-]{1,160}$/u.test(call.id)) protocol.push({ stage, issue: 'invalid_id' })
              used.add(call.id)
            }
          }
        }
        for (const chunk of chunks.reverse()) {
          let parsed
          try {
            parsed = JSON.parse(chunk)
          } catch {
            continue
          }
          if (!parsed.usage) continue
          const usage = parseOpenAiCompatibleProviderUsage(parsed.usage, { model, baseUrl })
          if (
            usage?.inputTokens === undefined ||
            usage.outputTokens === undefined ||
            usage.usageCompleteness === 'partial'
          )
            break
          row.reported++
          row.input += usage.inputTokens
          row.output += usage.outputTokens
          row.cached += usage.cacheReadTokens ?? 0
          const amount = settleCodingRuntimeCost({
            providerId: 'deepseek',
            model,
            usage,
            runId: 'peer',
            nodeId: 'build',
            projectId: 'fixture',
            userId: 'fixture',
            timestamp: new Date().toISOString(),
          })
          if (typeof amount.costUsd === 'number' && row.estimatedUsd !== null) row.estimatedUsd += amount.costUsd
          else row.estimatedUsd = null
          break
        }
      }
      return response
    } finally {
      if (row.reported !== row.calls) row.estimatedUsd = null
    }
  }
  const raw = createOpenAiCompatibleAgentProvider({
    id: 'deepseek',
    model,
    baseUrl,
    apiKey: 'host-placeholder',
    fetcher,
    thinking: { mode: 'disabled' },
    reviewOutputLimit: issueLimits.output,
    structuredRequestTimeoutMs: 45000,
  })
  const provider = trialNativeProvider(raw, () => ({ calls, requestBytes, previousBytes }), profile)
  return {
    provider,
    stats,
    protocol,
    checkpoint: () => ({ author: { ...stats.author }, previousBytes }),
    consumeReplay(snapshot: { author: Spend; previousBytes: number }) {
      const { author } = snapshot
      assert(
        author.calls >= calls &&
          author.bytes >= requestBytes &&
          author.calls <= issueLimits.calls &&
          author.bytes <= issueLimits.bytes,
      )
      Object.assign(stats.author, author)
      calls = author.calls
      requestBytes = author.bytes
      previousBytes = snapshot.previousBytes
    },
    async ask(input: NativeConversationRequest, phase: Stage) {
      assert(key && !approvedWire)
      stage = phase
      const request = provider.serializeNativeRequest!(input)
      assert.equal(codingDigest(request), input.nativeOperation?.version)
      approvedWire = codingDigest(request)
      try {
        return await provider.completeNativeConversation!(input)
      } finally {
        approvedWire = undefined
      }
    },
  }
}
