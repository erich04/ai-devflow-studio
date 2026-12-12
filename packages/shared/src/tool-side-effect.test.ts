import { describe, expect, it } from 'vitest'
import { classifyToolSideEffect, evaluateToolTimeoutDecision, type ToolTimeoutDeliveryState } from './tool-side-effect'

const deliveryStates: ToolTimeoutDeliveryState[] = ['not_sent', 'pre_execution', 'unknown_delivery', 'timed_out']
describe('tool timeout policy', () => {
  for (const [classification, names] of [
    ['read_only', [
      'read_file', 'read_file_slice', 'read_history', 'read_ranges', 'list_files', 'search_text',
      'repo_read', 'workspace_read', 'conversation_read',
      'list_directory', 'glob_files', 'find_symbol', 'find_references', 'repo_status',
      'read_source', 'list_skills', 'read_skill', 'list_mcp',
    ]],
    ['idempotent_write', ['update_plan']],
    ['non_idempotent_write', ['write_file', 'apply_patch', 'run_command', 'request_user_input', 'unknown', '__proto__', 'constructor']],
  ] as const) {
    it.each(names)('bounds retries for %s across delivery states', toolName => {
      expect(classifyToolSideEffect(toolName)).toBe(classification)
      for (const deliveryState of deliveryStates) for (const hasIdempotencyKey of [true, false]) {
        const input = { toolName, deliveryState, hasIdempotencyKey }
        const before = deliveryState === 'pre_execution' || deliveryState === 'not_sent'
        const retry = before || classification === 'read_only' || (classification === 'idempotent_write' && hasIdempotencyKey)
        expect(evaluateToolTimeoutDecision({ ...input, attempt: 0 })).toMatchObject({ retry, sideEffectClass: classification })
        for (const attempt of [1, 2, -1, 0.5, NaN, Infinity])
          expect(evaluateToolTimeoutDecision({ ...input, attempt })).toMatchObject({ retry: false, action: 'probe_or_confirm' })
        if (!before && classification === 'non_idempotent_write')
          expect(evaluateToolTimeoutDecision({ ...input, attempt: 0 }).reason).toBe('non_idempotent_timeout_requires_verification')
      }
    })
  }
})
