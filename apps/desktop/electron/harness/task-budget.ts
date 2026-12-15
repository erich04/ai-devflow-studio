import {
  modelExecutionRollout,
  validateNativeHistory,
  type AgentProvider,
  type NativeConversationRequest,
} from '@ai-devflow/shared'
import type { NativeCodingSession } from '../native-coding-session'
import { codingRequestBudget } from './capacity'
import { fitWireOutput, minimumCodingOutput, singleOutputLimit, type planDelivery } from './delivery-budget'
import { shortenListings } from './listing-projection'
import { codingPolicy } from './policy'
import { taskBudgetProjection } from './tool-menu'

// Only replace an ordinary request if even its fitted output does not fit
// under the task limit. Measurement is local. No reservation or dispatch here.
export function fitTaskBudget(
  session: NativeCodingSession,
  provider: AgentProvider,
  request: NativeConversationRequest,
  plan: ReturnType<typeof planDelivery>,
  wire: { serialized: string; originalOutput: number; registered: NativeConversationRequest['tools'] },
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
    const available = singleOutputLimit(plan, wire.serialized)
    if (available === undefined || available >= request.maxOutputTokens) return
    const policy = provider.resolveRequestPolicy(request)
    if (policy.capability !== 'deepseek-2026-10-10' || policy.maxOutputTokens !== request.maxOutputTokens) return
    const reduced = shortenListings(session, request, wire.registered, taskBudgetProjection)
    if (!reduced) return
    const { messages, tools, local } = reduced
    validateNativeHistory(messages)
    const next = { ...request, messages, tools, maxOutputTokens: wire.originalOutput }
    let serialized = provider.serializeNativeRequest(next)
    const output = fitWireOutput(plan, serialized, wire.originalOutput)
    if (output < wire.originalOutput) {
      next.maxOutputTokens = output
      serialized = provider.serializeNativeRequest(next)
    }
    const limit = singleOutputLimit(plan, serialized)
    if (limit === undefined || limit < output) return
    const capacity = codingRequestBudget(provider, next, serialized)
    if (
      capacity.blockedBy ||
      capacity.tokenPressure !== 'normal' ||
      capacity.outputTokens !== output ||
      capacity.bytes >= Buffer.byteLength(wire.serialized)
    )
      return
    provider.validateNativeRequest?.(next)
    return { request: next, serialized, local }
  } catch {
    // Preserve the existing quote and the ledger's authoritative refusal.
    return
  }
}
