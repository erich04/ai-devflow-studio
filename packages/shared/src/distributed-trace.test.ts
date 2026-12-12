import { expect, it } from 'vitest'
import { isValidTraceId, resolveOrCreateTraceId, summarizeTraceTiming, type TraceSpan } from './distributed-trace'

it('propagates a single safe token and replaces malformed or ambiguous headers', () => {
  const valid = 'trace_123.A-b'
  expect(resolveOrCreateTraceId(valid)).toBe(valid)
  expect(resolveOrCreateTraceId([valid])).toBe(valid)
  for (const header of ['', ' ', 'A\r\n', 'A\n', 'A\x00', 'a/b', 'a,b', 'a'.repeat(65), '客户', [], ['a', 'b'], undefined]) {
    expect(isValidTraceId(header)).toBe(false)
    const generated = resolveOrCreateTraceId(header)
    expect(isValidTraceId(generated)).toBe(true)
    expect(generated).not.toBe(resolveOrCreateTraceId(header))
  }
})

it('replaces credential prefixes and redaction matches before propagation', () => {
  for (const secret of ['sk-x', 'ghp_x', 'gho_x', 'ghu_x', 'ghs_x', 'ghr_x', 'github_pat_x', 'AKIA123', 'ASIA123',
    'Bearer', 'bearer-token', 'Basic.auth', 'xoxb-token', 'trace.sk-abcdef', 'trace.eyJabc.def.ghi']) {
    expect(isValidTraceId(secret)).toBe(false)
    expect(isValidTraceId(resolveOrCreateTraceId([secret]))).toBe(true)
  }
})

it('accounts for each phase once and ignores unusable durations', () => {
  const span = (phase: TraceSpan['phase'], durationMs: number): TraceSpan => ({
    traceId: 't', spanId: 's', component: 'worker', operation: 'run', startedAt: '', endedAt: '', status: 'ok', phase, durationMs,
  })
  expect(summarizeTraceTiming([]).activeRatioPct).toBe(0)
  expect(summarizeTraceTiming([span('model_io', 0)]).totalMs).toBe(0)
  expect(summarizeTraceTiming([span('active_execution', 20), span('queued', 5), span('waiting_approval', 10),
    span('model_io', 5), span('model_io', NaN), span('queued', -1)])).toEqual({
    totalMs: 40, activeExecutionMs: 20, waitingApprovalMs: 10, queuedMs: 5, modelIoMs: 5, activeRatioPct: 50,
  })
})
