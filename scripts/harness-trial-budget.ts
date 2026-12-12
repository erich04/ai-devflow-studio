import type { AgentProvider, NativeConversationRequest } from '../packages/shared/src/agent-review'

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
export function trialNativeProvider(raw: AgentProvider, consumed?: () => Consumption): AgentProvider {
  const limits = consumed ? issueLimits : fixtureLimits
  const allowed = new Set([
    'read_file',
    'write_file',
    'apply_patch',
    'propose_changeset',
    'submit_independent_checks',
    'compact_context',
  ])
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
    return { ...input, tools: input.tools.filter((t) => allowed.has(t.function.name)), maxOutputTokens: output(input) }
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
