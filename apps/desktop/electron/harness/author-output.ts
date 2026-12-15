import {
  expandedOutputAllowance,
  modelExecutionRollout,
  requestInputTokenBound,
  type AgentProvider,
  type NativeConversationRequest,
} from '@ai-devflow/shared'
import type { IndependentCheckSource } from '../native-coding-independent-verification'
import type { NativeCodingSession } from '../native-coding-session'
import { codingRequestBudget } from './capacity'
import type { planDelivery } from './delivery-budget'

// Only spend the existing final author attempt differently. The first recovery
// still shortens the draft at its original limit. Never replay a partial call.
export function expandedAuthorRequest(
  session: NativeCodingSession,
  source: IndependentCheckSource,
  provider: AgentProvider,
  request: NativeConversationRequest,
  plan: ReturnType<typeof planDelivery>,
) {
  const drafts = session.independentVerification?.drafts?.slice(-2)
  if (drafts?.length !== 2 || !modelExecutionRollout().stepRecovery) return
  if (drafts[0]!.attemptId === drafts[1]!.attemptId || plan.pendingSettlement) return
  const { prices, remainingTokens, remainingUsd } = plan
  if (!prices || remainingTokens === null || remainingUsd === null || plan.advice || plan.steps < 2) return
  if (!provider.resolveRequestPolicy || !provider.serializeNativeRequest) return
  const policy = provider.resolveRequestPolicy(request)
  if (policy.thinking.mode !== 'enabled') return
  const larger = expandedOutputAllowance(policy)
  if (!larger || policy.maxOutputTokens >= 16_384) return
  for (const draft of drafts) {
    if (
      !draft.truncated ||
      draft.objectiveVersion !== source.objectiveVersion ||
      draft.sourceDigest !== source.sourceDigest
    )
      return
    const attempt = session.attempts.find((a) => a.id === draft.attemptId)
    if (
      attempt?.status !== 'completed' ||
      attempt.capacity?.outputTokens !== policy.maxOutputTokens ||
      attempt.usage?.outputTokens !== policy.maxOutputTokens ||
      attempt.unbilledResponse
    )
      return
  }

  const next = { ...request, maxOutputTokens: Math.min(16_384, larger) }
  const resolved = provider.resolveRequestPolicy(next)
  if (resolved.maxOutputTokens > next.maxOutputTokens) return
  next.maxOutputTokens = resolved.maxOutputTokens
  if (next.maxOutputTokens <= policy.maxOutputTokens) return
  const serialized = provider.serializeNativeRequest(next)
  const cap = codingRequestBudget(provider, next, serialized)
  if (cap.blockedBy || (cap.remainingCalls !== null && cap.remainingCalls < 2)) return
  if (cap.remainingBytes !== null && cap.remainingBytes < 2 * cap.bytes) return
  // Leave space for another request at this wire size with the original
  // output limit. The host ledger still admits the actual request separately.
  const input = 2 * requestInputTokenBound(serialized)
  const output = next.maxOutputTokens + policy.maxOutputTokens
  if (input + output > remainingTokens) return
  if (input * prices.cacheMissInputUsdPerMillion + output * prices.outputUsdPerMillion > remainingUsd * 1e6)
    return
  return { maxOutputTokens: next.maxOutputTokens, serialized }
}
