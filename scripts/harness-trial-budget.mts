import {
  AgentProviderRequestError,
  type AgentProvider,
  type NativeConversationRequest,
} from '../packages/shared/src/agent-review'

export const issueLimits = {
  calls: 18,
  bytes: 640 * 1024,
  perRequest: 96 * 1024,
  output: 3072,
} as const

export const fixtureLimits = {
  calls: 10,
  perRequest: issueLimits.perRequest,
  output: 1536,
} as const

type Consumption = { calls: number; requestBytes: number; previousBytes: number }

// The loop preflights, hashes and validates a request before it calls complete.
// Use exactly the same restricted tool set and output policy at all four sites.
export function trialNativeProvider(raw: AgentProvider, consumed?: () => Consumption, profile: 'historic' | 'product' | 'collaboration' | 'handoff' = 'historic'): AgentProvider {
  const limits = consumed ? issueLimits : fixtureLimits
  const allowed = new Set([
    'read_file',
    'write_file',
    'apply_patch',
    'propose_changeset',
    'submit_independent_checks',
    'compact_context',
  ])
  if (profile === 'handoff') {
    // Project logs and its fixed test plan only, intersected with role capabilities.
    allowed.add('read_command')
    allowed.add('run_test_plan')
  }
  if (profile === 'collaboration' || profile === 'handoff') {
    allowed.add('report_findings')
    allowed.add('inspect_diff')
  }
  if (consumed)
    for (const tool of [
      'list_directory',
      'glob_files',
      'read_ranges',
      'search_text',
      'find_symbol',
      'read_history',
      'repo_status',
    ])
      allowed.add(tool)
  const output = (input: { maxOutputTokens?: number | undefined }) =>
    Math.min(input.maxOutputTokens ?? limits.output, limits.output)
  function project(input: NativeConversationRequest): NativeConversationRequest {
    return { ...input, tools: profile === 'product' && !consumed ? input.tools
        : input.tools.filter((t) => allowed.has(t.function.name) || (profile === 'product' && t.function.name === 'request_agent')), maxOutputTokens: output(input) }
  }
  return {
    ...raw,
    resolveRequestPolicy(input) {
      const policy = raw.resolveRequestPolicy!({ ...input, maxOutputTokens: output(input) })
      const totals = consumed?.()
      return {
        ...policy,
        maxInputBytes: Math.min(policy.maxInputBytes, limits.perRequest),
        ...(totals
          ? {
              dispatchRemaining: {
                calls: Math.max(0, issueLimits.calls - totals.calls),
                bytes: Math.max(0, issueLimits.bytes - totals.requestBytes),
                previousBytes: totals.previousBytes,
              },
            }
          : {}),
      }
    },
    serializeNativeRequest: (input) => raw.serializeNativeRequest!(project(input)),
    validateNativeRequest: (input) => raw.validateNativeRequest!(project(input)),
    completeNativeConversation: (input) => raw.completeNativeConversation!(project(input)),
  }
}

// Only the transport guard before fetch can prove that nothing was sent.
// Never convert a socket error or an interrupted response into this result.
export function checkTrialDispatch(reason: string) {
  if (reason)
    throw new AgentProviderRequestError({
      code: 'unknown_provider_failure',
      sanitizedCause: 'trial_dispatch_denied',
      billingState: 'not_incurred',
      deliveryState: 'not_sent',
      retryable: false,
    })
}

// Count the original paired results once. A provider view can repeat the same
// page after many later requests or lose it entirely during compaction.
export function searchOutcomes(messages: NativeConversationRequest['messages']) {
  const stats = { patterns: 0, empty: 0, emptyTestNames: 0, noExamples: 0, matched: 0, unknown: 0 }
  const pending = new Map<string, boolean>()
  for (const message of messages) {
    if (message.role !== 'tool') {
      pending.clear()
      if (message.role !== 'assistant') continue
      for (const call of message.tool_calls ?? []) {
        if (call.function.name !== 'glob_files') continue
        try {
          const pattern = JSON.parse(call.function.arguments)?.pattern
          if (typeof pattern === 'string') pending.set(call.id, /test|spec/iu.test(pattern))
        } catch {
          /* not a valid file pattern */
        }
      }
      continue
    }
    const test = pending.get(message.tool_call_id)
    if (test === undefined) continue
    pending.delete(message.tool_call_id)
    stats.patterns++
    try {
      const value = JSON.parse(message.content)
      if (!value?.error && value?.totalFiles === 0 && value?.emptyReason === 'no_matching_files') {
        stats.empty++
        if (test) stats.emptyTestNames++
        if (value.visibleScope?.testOrFixturePaths === 0) stats.noExamples++
      } else if (!value?.error && Number.isSafeInteger(value?.totalFiles) && value.totalFiles > 0) stats.matched++
      else stats.unknown++
    } catch {
      stats.unknown++
    }
  }
  return stats
}
