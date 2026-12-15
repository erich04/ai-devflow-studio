import { isDeepStrictEqual } from 'node:util'
import {
  expandedOutputAllowance,
  modelExecutionRollout,
  type AgentProvider,
  type NativeConversationRequest,
} from '@ai-devflow/shared'
import { codingHistory, runtimeStateMarker } from '../native-coding-context'
import type { NativeCodingSession } from '../native-coding-session'
import { compactAtBoundary, type CompactedContext } from '../ttl-microcompact'
import { codingRequestBudget } from './capacity'
import { preserveCodingResults } from './context-priority'
import { pairedOutputLimit, type planDelivery } from './delivery-budget'
import { codingPolicy } from './policy'
import { codingOutputProjection, withHistoryReader } from './tool-menu'

// The last user message is the host's correction notice. Keep its per-call
// counters on the wire only. Refuse to project an already altered history.
function shortenedListings(session: NativeCodingSession, request: NativeConversationRequest) {
  if (!request.tools.some((t) => t.function.name === 'read_history')) return
  const active = codingHistory(session)
  const last = active.at(-1),
    tail = request.messages.at(-1)
  if (last?.role !== 'user' || tail?.role !== 'user') return
  if (last.content !== tail.content && !tail.content.startsWith(last.content + '\n\n' + runtimeStateMarker)) return
  if (!isDeepStrictEqual(active.slice(0, -1), request.messages.slice(0, -1))) return

  const keep = preserveCodingResults(session, active)
  const listings = new Map<string, string>()
  for (const r of session.toolReceipts) {
    if (r.name !== 'glob_files' && r.name !== 'list_directory') continue
    if (
      r.effect !== 'read' ||
      r.status !== 'completed' ||
      r.objectiveVersion !== session.objectiveVersion ||
      r.error
    )
      continue
    const data = r.result as Record<string, unknown> | undefined
    if (!data || data.error || data.denied || data.executed === false) continue
    if (!Array.isArray(r.name === 'list_directory' ? data.entries : data.files)) continue
    listings.set(r.id, r.name)
  }
  if (!listings.size) return
  for (const message of active) {
    if (message.role !== 'assistant') continue
    for (const call of message.tool_calls ?? []) {
      if (listings.get(call.id) !== call.function.name) keep.add(call.id)
    }
  }
  const reduced = compactAtBoundary(active, 'transport_budget', { keepRecentToolResults: 1 }, undefined, keep)
  if (reduced.messages === active) return
  const local = { ...reduced, receipt: { ...reduced.receipt, reason: codingOutputProjection } }
  return { local, messages: [...local.messages.slice(0, -1), tail] }
}

// A length stop is charged. Adjust only the next ordinary correction turn.
// The loop still discards the incomplete call and stops on a second miss.
export function recoverToolOutput(
  session: NativeCodingSession,
  provider: AgentProvider,
  request: NativeConversationRequest,
  plan: ReturnType<typeof planDelivery>,
  registered: NativeConversationRequest['tools'] = request.tools,
) {
  const last = session.attempts.at(-1)
  if (!last?.toolOutputTruncated || session.invalidToolBatches !== 1 || !modelExecutionRollout().stepRecovery)
    return
  if (session.parent || session.privateAcceptanceFor || codingPolicy(session).strategy !== 'agent') return
  if (
    last.step !== session.steps ||
    last.objectiveVersion !== session.objectiveVersion ||
    last.status !== 'completed'
  )
    return
  const previous = last.capacity?.outputTokens
  if (
    !previous ||
    last.unbilledResponse ||
    last.usage?.outputTokens !== previous ||
    last.usage.usageCompleteness === 'partial' ||
    last.usage.missingUsageCount
  )
    return
  if (!request.tools.some((t) => t.function.name === 'apply_patch' || t.function.name === 'write_file')) return
  if (!provider.resolveRequestPolicy || !provider.serializeNativeRequest) return
  try {
    const policy = provider.resolveRequestPolicy(request)
    if (policy.thinking.mode !== 'enabled') return
    const larger = expandedOutputAllowance(policy)
    if (!larger) return
    const minimum = Math.max(previous, policy.maxOutputTokens)
    const ceiling = Math.min(larger, previous * 2, 16_384)
    if (ceiling <= minimum) return
    const fit = (
      messages: NativeConversationRequest['messages'],
      tools: NativeConversationRequest['tools'],
      local?: CompactedContext,
    ) => {
      let proposed = ceiling
      // Re-serialize if the provider or the remaining budget lowers our offer.
      for (let i = 0; i < 2 && proposed > minimum; i++) {
        const next = { ...request, messages, tools, maxOutputTokens: proposed }
        const actual = provider.resolveRequestPolicy!(next).maxOutputTokens
        if (actual <= minimum || actual > proposed) return
        next.maxOutputTokens = actual
        const serialized = provider.serializeNativeRequest!(next)
        const share = pairedOutputLimit(plan, serialized)
        if (share === undefined || share <= minimum) return
        if (share < actual) {
          proposed = share
          continue
        }
        const capacity = codingRequestBudget(provider, next, serialized)
        if (
          capacity.blockedBy ||
          capacity.tokenPressure !== 'normal' ||
          capacity.outputTokens !== actual ||
          (capacity.remainingCalls !== null && capacity.remainingCalls < 2) ||
          (capacity.remainingBytes !== null && capacity.bytes * 2 > capacity.remainingBytes)
        )
          return
        provider.validateNativeRequest?.(next)
        return { request: next, serialized, ...(local ? { local } : {}) }
      }
    }
    const full = fit(request.messages, request.tools)
    if (full) return full
    const tools = withHistoryReader(request.tools, registered)
    const reduced = shortenedListings(session, { ...request, tools })
    if (reduced) return fit(reduced.messages, tools, reduced.local)
  } catch {
    // Optional growth cannot make the already fitted turn unavailable.
    return
  }
}
