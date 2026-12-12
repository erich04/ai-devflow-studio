export type ToolSideEffectClass = 'read_only' | 'idempotent_write' | 'non_idempotent_write'
export type ToolTimeoutDeliveryState = 'not_sent' | 'pre_execution' | 'unknown_delivery' | 'timed_out'
const maxAutoRetries = 1

const registry = new Map<string, ToolSideEffectClass>([
  ['read_file', 'read_only'], ['read_file_slice', 'read_only'], ['read_history', 'read_only'], ['memory_search', 'read_only'],
  ['read_ranges', 'read_only'], ['list_files', 'read_only'], ['search_text', 'read_only'],
  ['repo_read', 'read_only'], ['workspace_read', 'read_only'], ['conversation_read', 'read_only'],
  ['list_directory', 'read_only'], ['glob_files', 'read_only'], ['find_symbol', 'read_only'],
  ['find_references', 'read_only'], ['repo_status', 'read_only'], ['read_source', 'read_only'],
  ['list_skills', 'read_only'], ['read_skill', 'read_only'], ['list_mcp', 'read_only'],
  ['update_plan', 'idempotent_write'],
  ['write_file', 'non_idempotent_write'], ['apply_patch', 'non_idempotent_write'],
  ['run_command', 'non_idempotent_write'], ['request_user_input', 'non_idempotent_write'],
])
export function classifyToolSideEffect(toolName: string): ToolSideEffectClass {
  return registry.get(toolName) ?? 'non_idempotent_write'
}

export function evaluateToolTimeoutDecision(input: {
  toolName: string; attempt: number; deliveryState: ToolTimeoutDeliveryState; hasIdempotencyKey?: boolean
}) {
  const sideEffectClass = classifyToolSideEffect(input.toolName)
  const stop = (reason: string) => ({ retry: false, action: 'probe_or_confirm' as const, sideEffectClass, reason })
  if (!Number.isSafeInteger(input.attempt) || input.attempt < 0) return stop('invalid_attempt')
  const beforeExecution = input.deliveryState === 'not_sent' || input.deliveryState === 'pre_execution'
  if (!beforeExecution) {
    if (input.deliveryState !== 'timed_out' && input.deliveryState !== 'unknown_delivery') return stop('invalid_delivery_state')
    if (sideEffectClass === 'non_idempotent_write') return stop('non_idempotent_timeout_requires_verification')
    if (sideEffectClass === 'idempotent_write' && input.hasIdempotencyKey !== true) return stop('idempotency_key_required')
  }
  if (input.attempt >= maxAutoRetries) return stop('auto_retry_limit_reached')
  return { retry: true, action: 'retry' as const, sideEffectClass, reason: beforeExecution ? 'before_execution' : sideEffectClass }
}
