import { resolveOrCreateTraceId, summarizeTraceTiming, type ExecutionJob, type TraceSpan } from '@ai-devflow/shared'

/** Only one phase owns each elapsed millisecond of this lease. */
export class RunTrace {
  readonly traceId: string
  private readonly spans: TraceSpan[] = []
  private phase: TraceSpan['phase'] = 'active_execution'
  private started = Date.now()

  constructor(job: ExecutionJob, traceId?: string) {
    this.traceId = resolveOrCreateTraceId(traceId)
    // updatedAt on claim is the server clock. Later leases do not expose their enqueue time.
    const queued = Date.parse(job.createdAt), claimed = Date.parse(job.updatedAt)
    if (job.attemptCount === 1 && Number.isFinite(queued) && Number.isFinite(claimed))
      this.spans.push(this.span('queued', queued, claimed, 'ok'))
  }

  private span(phase: TraceSpan['phase'], start: number, end: number, status: TraceSpan['status']): TraceSpan {
    return { traceId: this.traceId, spanId: String(this.spans.length + 1), component: 'worker', operation: phase,
      phase, startedAt: new Date(start).toISOString(), endedAt: new Date(end).toISOString(), durationMs: Math.max(0, end - start), status }
  }

  enter(phase: TraceSpan['phase'], status: TraceSpan['status'] = 'ok') {
    const now = Date.now()
    this.spans.push(this.span(this.phase, this.started, now, status))
    this.phase = phase
    this.started = now
  }

  summary(status: TraceSpan['status'] = 'ok') {
    return { traceId: this.traceId, timing: summarizeTraceTiming([...this.spans, this.span(this.phase, this.started, Date.now(), status)]) }
  }
}
