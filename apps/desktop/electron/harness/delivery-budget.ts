import {
  compatibleInputEstimate,
  requestInputTokenBound,
  resolveDeepSeekPricingSnapshot,
} from '@ai-devflow/shared'
import type { CodingModelAttempt, NativeCodingSession } from '../native-coding-session'

type Resource = 'steps' | 'time' | 'tokens' | 'cost'
type Clock = { steps: number; milliseconds: number; now: string; verified: boolean }
const nonnegative = (n: number | undefined): n is number => Number.isSafeInteger(n) && n! >= 0

function observed(attempt: CodingModelAttempt, prices: ReturnType<typeof resolveDeepSeekPricingSnapshot>) {
  const u = attempt.usage
  if (
    attempt.status !== 'completed' ||
    !u ||
    u.usageCompleteness === 'partial' ||
    u.missingUsageCount ||
    !nonnegative(u.inputTokens) ||
    !nonnegative(u.outputTokens)
  )
    return
  const hits = u.cacheReadTokens ?? 0
  if (!nonnegative(hits) || hits > u.inputTokens) return
  const misses = u.inputTokens - hits
  return {
    tokens: misses + u.outputTokens,
    time: Math.max(0, Date.parse(attempt.completedAt ?? attempt.createdAt) - Date.parse(attempt.createdAt)),
    usd: prices
      ? (hits * prices.cacheHitInputUsdPerMillion +
          misses * prices.cacheMissInputUsdPerMillion +
          u.outputTokens * prices.outputUsdPerMillion) /
        1e6
      : 0,
  }
}

// A local planning estimate based on already persisted attempts. Peak pricing
// is deliberately conservative. Only the transactional budget guard can grant
// a request. Do not send account balances, child text or actual prices to a model.
export function planDelivery(session: NativeCodingSession, scope: NativeCodingSession[], clock: Clock) {
  const task = session.taskBudget
  const prices = clock.verified
    ? resolveDeepSeekPricingSnapshot({
        providerId: session.providerId,
        model: session.model,
        timestamp: clock.now,
        worstCase: true,
      })
    : null
  let ownTokens = 0,
    ownCost = 0,
    rootTokens = 0,
    rootCost = 0
  const seen = new Set<string>()
  let complete = true
  let pendingSettlement = false
  const recent = []
  for (const current of scope) {
    if (
      task &&
      (current.taskBudget?.rootId !== task.rootId ||
        current.localProjectId !== session.localProjectId ||
        current.model !== session.model ||
        current.providerId !== session.providerId)
    ) {
      complete = false
      continue
    }
    for (const a of current.attempts) {
      if (a.usage?.settlementStatus === 'pending') pendingSettlement = true
      if (a.status === 'not_sent' || (a.status === 'completed' && a.unbilledResponse)) continue
      if (seen.has(a.id)) {
        complete = false
        continue
      }
      seen.add(a.id)
      const use = observed(a, prices)
      if (!use) {
        complete = false
        continue
      }
      rootTokens += use.tokens
      rootCost += use.usd
      if (current.id === session.id) {
        ownTokens += use.tokens
        ownCost += use.usd
        recent.push(use)
      }
    }
  }
  const remainingTokens =
    task && complete ? Math.max(0, Math.min(task.rootMaxTokens - rootTokens, task.maxTokens - ownTokens)) : null
  const remainingUsd =
    task && complete && prices
      ? Math.max(0, Math.min(task.rootMaxCostUsd - rootCost, task.maxCostUsd - ownCost))
      : null
  const history = recent.slice(-3)
  const average = (key: 'time' | 'tokens' | 'usd') =>
    history.reduce((n, item) => n + item[key], 0) / Math.max(1, history.length)
  const limits: [Resource, number][] = [['steps', clock.steps]]
  if (average('time') > 0) limits.push(['time', clock.milliseconds / average('time')])
  if (remainingTokens !== null && average('tokens') > 0)
    limits.push(['tokens', remainingTokens / average('tokens')])
  if (remainingUsd !== null && average('usd') > 0) limits.push(['cost', remainingUsd / average('usd')])
  const [resource, turns] = limits.sort((a, b) => a[1] - b[1])[0]!
  const advice =
    turns < 4
      ? {
          resource,
          estimatedCalls: Math.max(0, Math.floor(turns)),
          instruction:
            'Tight delivery budget. Stop broad searches. Use verified evidence for a focused edit, check and submit. If blocked, report specific missing evidence. Do not skip required checks.',
        }
      : undefined
  const local =
    !clock.verified && session.providerId === 'local' && task?.maxCostUsd === 0 && task.rootMaxCostUsd === 0
  return { remainingTokens, remainingUsd, prices, advice, steps: clock.steps, local, pendingSettlement }
}

function affordableOutput(plan: ReturnType<typeof planDelivery>, inputBound: number, turns: 1 | 2) {
  const { remainingTokens, remainingUsd, prices } = plan
  if (remainingTokens === null) return
  const tokens = remainingTokens / turns - inputBound
  if (plan.local) return Math.floor(tokens)
  if (!prices || remainingUsd === null) return
  const cost =
    ((remainingUsd * 1e6) / turns - inputBound * prices.cacheMissInputUsdPerMillion) / prices.outputUsdPerMillion
  return Math.floor(Math.min(tokens, cost))
}

// Used only for the ordinary request after its normal output fit. A missing
// or incomplete account cannot justify changing the visible coding history.
export function fitsOneCall(plan: ReturnType<typeof planDelivery>, wire: string, output: number) {
  const { remainingTokens, remainingUsd, prices } = plan
  if (
    plan.local ||
    plan.steps < 1 ||
    plan.pendingSettlement ||
    !prices ||
    remainingTokens === null ||
    remainingUsd === null
  )
    return
  // Use the forward charge from verifiedModelCallBound. Inverting a price
  // and flooring it can lose one output token at an exact budget boundary.
  const input = requestInputTokenBound(wire)
  const cost = (input * prices.cacheMissInputUsdPerMillion + output * prices.outputUsdPerMillion) / 1e6
  return input + output <= remainingTokens && cost <= remainingUsd
}

// An optional increase needs room for a second call of equal size. Unlike
// ordinary dispatch, neither a one-turn fallback nor a minimum is appropriate.
export function pairedOutputLimit(plan: ReturnType<typeof planDelivery>, wire: string) {
  if (plan.local || plan.steps < 2 || plan.pendingSettlement || (plan.advice && plan.advice.estimatedCalls < 2))
    return
  return affordableOutput(plan, requestInputTokenBound(wire), 2)
}

export const minimumCodingOutput = 2048

// Keep room for a subsequent submission when the same wire size would fit
// twice. This can only lower the requested output; never change a grant or
// pretend that an unaffordable minimum has been admitted.
export function fitCodingOutput(plan: ReturnType<typeof planDelivery>, inputBound: number, requested: number) {
  const minimum = Math.min(minimumCodingOutput, requested)
  const pair = plan.steps > 1 ? affordableOutput(plan, inputBound, 2) : undefined
  const share = pair !== undefined && pair >= minimum ? pair : affordableOutput(plan, inputBound, 1)
  return share === undefined ? requested : Math.min(requested, Math.max(minimum, share))
}

export function fitWireOutput(plan: ReturnType<typeof planDelivery>, serialized: string, requested: number) {
  const tokens = plan.local ? compatibleInputEstimate(serialized) : requestInputTokenBound(serialized)
  return fitCodingOutput(plan, tokens, requested)
}
