import type { AgentProviderUsage } from './domain'
import { resolveDeepSeekPricingSnapshot } from './cost'

type ReceiptMessage = {
  id?: string
  role: string
  usage?: AgentProviderUsage
  provider?: { id: string; model?: string }
  attempt?: { turnId: string; status: string }
}

/** Reprice the last five fully observed questions at the selected model's
 * current tier. The UI never uses this estimate to settle or authorize spend. */
export function estimateConversationQuestionCost(input: {
  messages: readonly ReceiptMessage[]
  providerId: string
  model: string
  now: string
}): number | null {
  const price = resolveDeepSeekPricingSnapshot({
    providerId: input.providerId,
    model: input.model,
    timestamp: input.now,
    worstCase: false,
  })
  if (!price) return null
  const counter = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  const cost = ({ provider, usage: u }: ReceiptMessage) => {
    if (
      !provider ||
      provider.id !== input.providerId ||
      (provider.model !== undefined && provider.model !== input.model) ||
      u?.billingProvider !== 'deepseek' ||
      u.usageCompleteness !== 'final' ||
      u.missingUsageCount ||
      !counter(u.inputTokens) ||
      !counter(u.outputTokens)
    )
      return null
    const inputRate =
      counter(u.cacheReadTokens) &&
      counter(u.cacheMissTokens) &&
      u.cacheReadTokens + u.cacheMissTokens === u.inputTokens
        ? u.cacheReadTokens * price.cacheHitInputUsdPerMillion + u.cacheMissTokens * price.cacheMissInputUsdPerMillion
        : u.inputTokens * price.cacheMissInputUsdPerMillion
    return (inputRate + u.outputTokens * price.outputUsdPerMillion) / 1_000_000
  }
  const samples: number[] = []
  let question: string | undefined
  let receipts: ReceiptMessage[] = []
  for (const m of input.messages) {
    if (m.role === 'user') {
      question = m.id
      receipts = []
    } else if (m.role === 'notice' && (m.provider || m.attempt || m.usage)) {
      receipts.push(m)
    } else if (m.role === 'assistant') {
      // Current conversations store usage on individual calls, not the answer.
      // A single unknown call invalidates the turn. Do not infer grouping from time.
      if (receipts.length) {
        const seen = new Set<string>()
        let sum = 0
        const complete = receipts.every((receipt) => {
          if (
            !question ||
            receipt.attempt?.turnId !== question ||
            receipt.attempt.status !== 'completed' ||
            receipt.provider?.model !== input.model
          )
            return false
          const amount = cost(receipt)
          if (amount === null) return false
          for (const id of receipt.usage?.budgetAttemptIds ?? []) {
            if (!id || seen.has(id)) return false
            seen.add(id)
          }
          sum += amount
          return true
        })
        if (complete) samples.push(sum)
      } else {
        // Older messages own an aggregate usage record on the answer itself.
        const amount = cost(m)
        if (amount !== null) samples.push(amount)
      }
      question = undefined
      receipts = []
    }
  }
  const recent = samples.slice(-5).sort((a, b) => a - b)
  if (!recent.length) return null
  const middle = Math.floor(recent.length / 2)
  return recent.length % 2 ? recent[middle]! : (recent[middle - 1]! + recent[middle]!) / 2
}
