import {
  modelExecutionRollout,
  validateNativeHistory,
  type AgentProvider,
  type NativeConversationRequest,
} from '@ai-devflow/shared'
import type { NativeCodingSession } from '../native-coding-session'
import { codingRequestBudget } from './capacity'
import { fitWireOutput, minimumCodingOutput, fitsOneCall, type planDelivery } from './delivery-budget'
import { shortenDiscovery } from './listing-projection'
import { codingPolicy } from './policy'
import { taskBudgetProjection } from './tool-menu'

// The loop owns this turn's request. Keep its allowance, wire and quote
// in sync for both the full attempt and the optional smaller view.
export function fitTurnOutput(
  plan: ReturnType<typeof planDelivery>,
  provider: AgentProvider,
  request: NativeConversationRequest,
  serialized: string,
) {
  if (!request.maxOutputTokens || !provider.serializeNativeRequest) throw Error('Unresolved coding request')
  const output = fitWireOutput(plan, serialized, request.maxOutputTokens)
  if (output === request.maxOutputTokens) return serialized
  request.maxOutputTokens = output
  return provider.serializeNativeRequest(request)
}

// Only replace an ordinary request if even its fitted output does not fit
// under the task limit. Measurement is local. No reservation or dispatch here.
export function fitTaskBudget(
  session: NativeCodingSession,
  provider: AgentProvider,
  request: NativeConversationRequest,
  plan: ReturnType<typeof planDelivery>,
  wire: {
    serialized: string
    cold?: boolean
    originalOutput: number
    registered: NativeConversationRequest['tools']
  },
) {
  if (
    !session.taskBudget ||
    session.parent ||
    session.privateAcceptanceFor ||
    codingPolicy(session).strategy !== 'agent'
  )
    return
  const rollout = modelExecutionRollout()
  if (
    !rollout.stepRecovery ||
    !rollout.longContent ||
    !provider.serializeNativeRequest ||
    !provider.resolveRequestPolicy
  )
    return
  if (!request.maxOutputTokens || request.maxOutputTokens > minimumCodingOutput) return
  try {
    if (fitsOneCall(plan, wire.serialized, request.maxOutputTokens) !== false) return
    const policy = provider.resolveRequestPolicy(request)
    if (policy.capability !== 'deepseek-2026-10-10' || policy.maxOutputTokens !== request.maxOutputTokens) return
    // Keep searches intact whenever the ordinary listing-only view fits.
    for (const scope of ['listings', 'earlier_searches'] as const) {
      if (scope === 'earlier_searches' && (wire.cold || session.attempts.at(-1)?.toolOutputTruncated)) return
      const reduced = shortenDiscovery(session, request, wire.registered, taskBudgetProjection, scope)
      if (!reduced) continue
      const { messages, tools, local } = reduced
      validateNativeHistory(messages)
      const next = { ...request, messages, tools, maxOutputTokens: wire.originalOutput }
      const serialized = fitTurnOutput(plan, provider, next, provider.serializeNativeRequest(next))
      if (!fitsOneCall(plan, serialized, next.maxOutputTokens)) continue
      const capacity = codingRequestBudget(provider, next, serialized)
      if (capacity.blockedBy === 'task_calls' || capacity.outputTokens !== next.maxOutputTokens) return
      if (
        capacity.blockedBy ||
        capacity.tokenPressure !== 'normal' ||
        capacity.bytes >= Buffer.byteLength(wire.serialized)
      )
        continue
      provider.validateNativeRequest?.(next)
      return { request: next, serialized, local }
    }
  } catch {
    // Preserve the existing quote and the ledger's authoritative refusal.
    return
  }
}
