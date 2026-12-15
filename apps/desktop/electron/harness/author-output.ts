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

// Separate from the provider ceiling. Never lift an already generous
// desktop default or ask for more than a bounded private authoring turn.
const maxExpandedOutput = 16_384

// Only spend the existing final author attempt differently. The first recovery
// still shortens the draft at its original limit. Never replay a partial call.
export function expandedAuthorRequest(
  session: NativeCodingSession,
  source: IndependentCheckSource,
  provider: AgentProvider,
  request: NativeConversationRequest,
  plan: ReturnType<typeof planDelivery>,
  codingPreview: () => NativeConversationRequest | undefined,
) {
  const drafts = session.independentVerification?.drafts?.slice(-2)
  if (drafts?.length !== 2 || !modelExecutionRollout().stepRecovery) return
  if (drafts[0]!.attemptId === drafts[1]!.attemptId || plan.pendingSettlement) return
  const { prices, remainingTokens, remainingUsd } = plan
  if (!prices || remainingTokens === null || remainingUsd === null || plan.steps < 2) return
  if (plan.advice && plan.advice.estimatedCalls < 2) return
  if (!provider.resolveRequestPolicy || !provider.serializeNativeRequest) return
  const policy = provider.resolveRequestPolicy(request)
  if (policy.thinking.mode !== 'enabled') return
  const larger = expandedOutputAllowance(policy)
  if (!larger || policy.maxOutputTokens >= maxExpandedOutput) return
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

  // Speculative serialization must never consume a dispatch or prevent
  // the originally scheduled, smaller draft from being admitted.
  try {
    const next = { ...request, maxOutputTokens: Math.min(maxExpandedOutput, larger) }
    const resolved = provider.resolveRequestPolicy(next)
    if (resolved.maxOutputTokens > next.maxOutputTokens || resolved.maxOutputTokens <= policy.maxOutputTokens)
      return
    next.maxOutputTokens = resolved.maxOutputTokens
    next.systemPrompt += `\nThis request allows ${next.maxOutputTokens} output tokens including reasoning. The prior cutoff is historical. Return the complete tool call promptly.`
    const serialized = provider.serializeNativeRequest(next)
    const cap = codingRequestBudget(provider, next, serialized)
    if (cap.blockedBy || (cap.remainingCalls !== null && cap.remainingCalls < 2)) return

    // The developer may have much more history. Only its local size estimate
    // is used here. No developer text is projected into the private prompt.
    const coding = codingPreview()
    if (!coding) return
    const wire = provider.serializeNativeRequest(coding)
    const budget = codingRequestBudget(provider, coding, wire)
    if (budget.blockedBy) return
    if (cap.remainingBytes !== null && cap.remainingBytes < cap.bytes + budget.bytes) return

    const input = requestInputTokenBound(serialized) + requestInputTokenBound(wire)
    const output = next.maxOutputTokens + budget.outputTokens
    if (input + output > remainingTokens) return
    const cost = (input * prices.cacheMissInputUsdPerMillion + output * prices.outputUsdPerMillion) / 1e6
    if (cost > remainingUsd) return
    return { maxOutputTokens: next.maxOutputTokens, systemPrompt: next.systemPrompt, serialized }
  } catch {
    return
  }
}
