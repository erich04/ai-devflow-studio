import { redactSecrets } from './redaction'

export const DEVFLOW_TRACE_HEADER = 'x-devflow-trace-id'
const credentialPrefix = /^(?:sk-|gh[pousr]_|github_pat_|AKIA|ASIA|Bearer|Basic|xox[baprs]-)/i

// A single ASCII token, safe for headers, structured logs and audit keys.
export function isValidTraceId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 64 &&
    /^[A-Za-z0-9]/.test(value) && !/[^A-Za-z0-9._-]/.test(value) &&
    !credentialPrefix.test(value) && !redactSecrets(value).redacted
}

export function resolveOrCreateTraceId(header?: string | readonly string[]): string {
  const value = typeof header === 'string' ? header : header?.length === 1 ? header[0] : undefined
  return isValidTraceId(value) ? value : globalThis.crypto.randomUUID()
}

export interface TraceSpan {
  traceId: string
  spanId: string
  parentSpanId?: string
  component: string
  operation: string
  phase: 'active_execution' | 'waiting_approval' | 'queued' | 'model_io'
  startedAt: string
  endedAt: string
  durationMs: number
  status: 'ok' | 'error'
}

/** Elapsed time in sequential, mutually exclusive execution phases. */
export function summarizeTraceTiming(spans: readonly TraceSpan[]) {
  const phases = { active_execution: 0, waiting_approval: 0, queued: 0, model_io: 0 }
  for (const span of spans) {
    if (Number.isFinite(span.durationMs) && span.durationMs > 0) phases[span.phase] += span.durationMs
  }
  const totalMs = Object.values(phases).reduce((sum, ms) => sum + ms, 0)
  return { totalMs, activeExecutionMs: phases.active_execution, waitingApprovalMs: phases.waiting_approval,
    queuedMs: phases.queued, modelIoMs: phases.model_io,
    activeRatioPct: totalMs ? phases.active_execution / totalMs * 100 : 0 }
}

export const executionOperations = [
  'container_acquire', 'container_release', 'run_command', 'model_request', 'acceptance',
  'prepare_delivery', 'recall', 'read_file', 'write_file', 'list_files', 'read_history',
  'set_plan', 'verify_container', 'model_route', 'model_backoff',
] as const
export type ExecutionOperation = typeof executionOperations[number]
export const maxTraceOperations = 64
