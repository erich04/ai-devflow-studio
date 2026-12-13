import {
  maxTraceOperations as maxOperations,
  type ExecutionOperation as Operation,
  resolveOrCreateTraceId,
  summarizeTraceTiming,
  type GatewayRoute,
  type GatewayOutcome,
  type ExecutionJob,
  type TraceSpan,
} from '@ai-devflow/shared'

/** Only one phase owns each elapsed millisecond of this lease. */
export class RunTrace {
  readonly traceId: string
  private readonly spans: TraceSpan[] = []
  private readonly epoch: number
  private count = 0
  private readonly routes: Array<GatewayRoute & { outcome: GatewayOutcome }> = []
  private omittedRoutes = 0

  routed(route: GatewayRoute, outcome: GatewayOutcome) {
    if (this.routes.length === 32) {
      this.routes.shift()
      this.omittedRoutes++
    }
    this.routes.push({ ...route, outcome })
  }
  private readonly operations: Array<{
    traceId: string
    leaseEpoch: number
    spanId: string
    operation: Operation
    startedAt: string
    durationMs: number
    status: 'ok' | 'error'
  }> = []
  private phase: TraceSpan['phase'] = 'active_execution'
  private started = Date.now()

  constructor(job: ExecutionJob, traceId?: string) {
    this.traceId = resolveOrCreateTraceId(job.traceId ?? traceId)
    this.epoch = job.leaseEpoch
    // updatedAt on claim is the server clock. Later leases do not expose their enqueue time.
    const queued = Date.parse(job.createdAt),
      claimed = Date.parse(job.updatedAt)
    if (job.attemptCount === 1 && Number.isFinite(queued) && Number.isFinite(claimed))
      this.spans.push(this.span('queued', queued, claimed, 'ok'))
  }

  private span(phase: TraceSpan['phase'], start: number, end: number, status: TraceSpan['status']): TraceSpan {
    return {
      traceId: this.traceId,
      spanId: String(this.spans.length + 1),
      component: 'worker',
      operation: phase,
      phase,
      startedAt: new Date(start).toISOString(),
      endedAt: new Date(end).toISOString(),
      durationMs: Math.max(0, end - start),
      status,
    }
  }

  enter(phase: TraceSpan['phase'], status: TraceSpan['status'] = 'ok') {
    const now = Date.now()
    if (this.phase === 'model_io') this.record('model_request', this.started, now, status)
    this.spans.push(this.span(this.phase, this.started, now, status))
    this.phase = phase
    this.started = now
  }

  // Operations can nest (e.g. a verifier in acceptance). The independent
  // phase clock above is authoritative for elapsed totals. No arguments,
  // outputs, paths, provider responses or exception text enter this stream.
  private record(operation: Operation, start: number, end: number, status: 'ok' | 'error') {
    if (this.operations.length === maxOperations) {
      // Keep the lease opening, the first example of every observed operation
      // and outcome, then the latest tail. A noisy setup can put recall or
      // the first failed check well after the opening eight spans.
      const seen = new Set<string>()
      const evict = this.operations.findIndex((item, i) => {
        const key = item.operation + '/' + item.status
        if (i >= 8 && seen.has(key)) return true
        seen.add(key)
        return false
      })
      // The vocabulary fits today. Even if it grows, never overrun the bound.
      this.operations.splice(evict < 0 ? 8 : evict, 1)
    }
    this.operations.push({
      traceId: this.traceId,
      leaseEpoch: this.epoch,
      spanId: `${this.epoch}.${++this.count}`,
      operation,
      startedAt: new Date(start).toISOString(),
      durationMs: Math.max(0, end - start),
      status,
    })
  }

  async step<T>(name: Operation, work: () => Promise<T>, ok?: (value: T) => boolean): Promise<T> {
    const start = Date.now()
    let status: 'ok' | 'error' = 'error'
    try {
      const value = await work()
      if (!ok || ok(value)) status = 'ok'
      return value
    } finally {
      this.record(name, start, Date.now(), status)
    }
  }

  summary(status: TraceSpan['status'] = 'ok') {
    return {
      traceId: this.traceId,
      ...(this.routes.length && {
        gatewayRoutes: this.routes.map((r) => ({ ...r, traceId: this.traceId, leaseEpoch: this.epoch })),
        omittedRoutes: this.omittedRoutes,
      }),
      operations: this.operations.map((op) => ({ ...op })),
      omittedOperations: this.count - this.operations.length,
      timing: summarizeTraceTiming([...this.spans, this.span(this.phase, this.started, Date.now(), status)]),
    }
  }
}
