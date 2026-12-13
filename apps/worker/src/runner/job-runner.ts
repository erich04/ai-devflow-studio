import { randomUUID } from 'node:crypto'
import {
  canonicalExecutionJson, digestExecutionJson, ExecutionJobError, executionObject, verifyExecutionJobPayload, type ExecutionJob,
  type ExecutionJobFilter, type ExecutionJobQueue, type ExecutionObject,
} from '@ai-devflow/shared'
import { mintRunToken, maxTokenLifetimeSeconds, type EgressScope } from '../proxy/run-token'
import { boundedInteger, type SandboxHandle, type SandboxProvider } from '../sandbox/sandbox-provider'
import { CloudBudgetError, type CloudBudgetClient, type LeaseBudgetClient } from './cloud-budget'
import { DeliveryError } from './verified-delivery'
import { AttemptMeter } from './attempt-meter'
import { RunTrace } from './run-trace'
import { untilAborted } from './abortable-operation'

export interface TaskExecutionContext {
  trace?: RunTrace
  recordContainer?: AttemptMeter['record']
  budgetClient?: CloudBudgetClient
  /** Finish any in-flight accounting before releasing the lease on cancellation. */
  trackModelCall?(call: Promise<unknown>): void
  toolTimeoutDecisions?: ExecutionObject[]
  job: ExecutionJob
  sandbox: SandboxProvider
  handle: SandboxHandle
  signal: AbortSignal
  timeoutMs: number
  runToken: string
  proxyUrl: string
}
export interface JobRunnerOptions {
  budgetClient?: LeaseBudgetClient
  queue: ExecutionJobQueue
  workerId: string
  sandbox: SandboxProvider
  /** Host-owned workspace allocation. Supply a dedicated directory for this lease. */
  workspaceFor(job: ExecutionJob): string | Promise<string>
  /** Trusted host policy chooses credential capabilities for this job. */
  egressFor(job: ExecutionJob): { allowedHosts: string[]; allowedScopes: EgressScope[] }
  signingSecret: string | Buffer
  proxyUrl: string
  leaseDurationMs?: number
  taskTimeoutMs?: number
  pollIntervalMs?: number
  reconcileIntervalMs?: number
  maxConcurrency?: number
  filter?: ExecutionJobFilter
  taskExecutor?(context: TaskExecutionContext): Promise<ExecutionObject>
  onEvent?(event: RunnerEvent): void
}
export interface RunnerEvent {
  outcome: 'idle' | 'completed' | 'failed' | 'requeued' | 'fenced' | 'lease_uncertain' | 'worker_error'
  jobId?: string
}
async function executeCommand({ job, sandbox, handle, signal, timeoutMs, toolTimeoutDecisions = [] }: TaskExecutionContext): Promise<ExecutionObject> {
  const argv = job.payload.argv
  if (!Array.isArray(argv) || !argv.length || !argv.every((arg): arg is string => typeof arg === 'string')) throw new Error('Invalid command payload')
  const result = await untilAborted(signal, () => sandbox.exec(handle, { argv, signal, timeoutMs }),
    { toolName: 'run_command', attempt: 0, decisions: toolTimeoutDecisions })
  if (result.timedOut || result.exitCode !== 0) throw new Error('Sandbox command failed')
  return { ...result }
}
function isFenced(error: unknown) { return error instanceof ExecutionJobError && error.code === 'FENCED' }

export class JobRunner {
  private readonly maxConcurrency: number
  private readonly duration: number
  private readonly timeout: number
  private readonly pollMs: number
  private readonly reconcileMs: number
  private service: AbortController | undefined
  private loops: Promise<void[]> | undefined
  constructor(private readonly options: JobRunnerOptions) {
    this.maxConcurrency = boundedInteger(options.maxConcurrency ?? 1, 32, 'worker concurrency')
    if (this.maxConcurrency > 1 && !options.queue.claimableExecutionJobs) throw new Error('Queue does not support demand')
    this.duration = boundedInteger(options.leaseDurationMs ?? 30_000, 86_400_000, 'lease duration')
    this.timeout = boundedInteger(options.taskTimeoutMs ?? 300_000, (maxTokenLifetimeSeconds - 2) * 1000, 'task timeout')
    this.pollMs = boundedInteger(options.pollIntervalMs ?? 1000, 3_600_000, 'poll interval')
    this.reconcileMs = boundedInteger(options.reconcileIntervalMs ?? 5000, 3_600_000, 'reconcile interval')
    if (options.filter?.sandboxMode && options.filter.sandboxMode !== options.sandbox.kind) throw new Error('Incompatible sandbox mode')
  }
  private emit(outcome: RunnerEvent['outcome'], jobId?: string): RunnerEvent {
    const event = jobId ? { outcome, jobId } : { outcome }
    this.options.onEvent?.(event)
    return event
  }
  private async claim(stop?: AbortSignal) {
    const { queue, workerId, sandbox, filter } = this.options
    stop?.throwIfAborted()
    const traceId = randomUUID()
    const job = await queue.claimNextExecutionJob(workerId, this.duration, { ...filter, sandboxMode: sandbox.kind }, traceId)
    return job && { job, traceId:job.traceId??traceId }
  }
  async runOnce(stop?: AbortSignal): Promise<RunnerEvent> {
    const claim = await this.claim(stop)
    return claim ? this.execute(claim, stop) : this.emit('idle')
  }
  private async execute({ job, traceId }: { job: ExecutionJob; traceId: string }, stop?: AbortSignal): Promise<RunnerEvent> {
    const { queue, workerId, sandbox, proxyUrl } = this.options
    const meter = new AttemptMeter()
    const trace = new RunTrace(job, traceId)
    const toolTimeoutDecisions: ExecutionObject[] = []
    const fence = { jobId: job.id, workerId, leaseEpoch: job.leaseEpoch, inputDigest: job.inputDigest, traceId }
    const budgetClient = this.options.budgetClient?.(fence)
    const controller = new AbortController()
    const signal = stop ? AbortSignal.any([stop, controller.signal]) : controller.signal
    const timer = setTimeout(() => controller.abort(new DOMException('Task deadline reached', 'TimeoutError')), this.timeout)
    let lost: 'fenced' | 'lease_uncertain' | undefined
    let pending: Promise<void> | undefined
    let accounting: Promise<unknown> | undefined
    const heartbeat = setInterval(() => {
      if (pending || lost || (signal.aborted && !accounting)) return
      pending = Promise.resolve().then(() => queue.heartbeatExecutionJob(job.id, workerId, job.leaseEpoch, this.duration, undefined, traceId))
        .then(() => {}, error => {
          lost = isFenced(error) ? 'fenced' : 'lease_uncertain'
          controller.abort(new Error('Lease lost'))
        }).finally(() => { pending = undefined })
    }, Math.max(1, Math.floor(this.duration / 3)))
    let handle: SandboxHandle | undefined
    let summary: ExecutionObject | undefined
    let failureCode = 'TASK_FAILED'
    let failureEvidence: ExecutionObject = {}
    let unsettledCall: CloudBudgetError['unsettledCall']
    try {
      signal.throwIfAborted()
      if (job.sandboxMode !== sandbox.kind || !await verifyExecutionJobPayload(job)) throw new Error('Invalid claimed input')
      const workspacePath = await untilAborted(signal, async () => this.options.workspaceFor(job))
      const egress = this.options.egressFor(job)
      const runToken = mintRunToken({ ...egress, orgId: job.orgId, projectId: job.projectId,
        runId: job.id, jti: randomUUID(), exp: Math.ceil((Date.now() + this.timeout) / 1000) + 1 }, this.options.signingSecret)
      // All native model calls are host-dispatched, including executors with their own budget client.
      const expose = job.executorKind !== 'native' && !budgetClient && egress.allowedHosts.length && egress.allowedScopes.length
      const env = { DEVFLOW_PROXY_URL: proxyUrl, ...(expose && { DEVFLOW_RUN_TOKEN: runToken }) }
      meter.acquiring()
      handle = await trace.step('container_acquire',()=>sandbox.acquire({ workspacePath, env, signal }))
      meter.acquired()
      const context: TaskExecutionContext = { job, sandbox, handle, signal, timeoutMs: this.timeout, runToken, proxyUrl,
        trace, recordContainer: meter.record, toolTimeoutDecisions, ...(budgetClient && { budgetClient }),
        trackModelCall(call) { accounting = call } }
      const result = await untilAborted(signal, () => this.options.taskExecutor ? this.options.taskExecutor(context) :
        trace.step('run_command',()=>executeCommand(context)))
      const json = canonicalExecutionJson(result)
      summary = executionObject(JSON.parse(json.replaceAll(runToken, '[REDACTED]')))
    } catch (error) {
      if (error instanceof CloudBudgetError) unsettledCall = error.unsettledCall
      if (stop?.aborted) failureCode = 'WORKER_STOPPED'
      else if (signal.aborted) failureCode = 'TASK_TIMEOUT'
      else if (error instanceof DeliveryError) {
        failureCode = error.code
        if (error.evidence) failureEvidence = executionObject(error.evidence)
      }
      else if (error instanceof CloudBudgetError) failureCode = error.code
      else if (toolTimeoutDecisions.at(-1)?.retry === false) failureCode = 'TOOL_TIMEOUT_REQUIRES_VERIFICATION'
    } finally {
      await accounting?.catch(error => {
        if (error instanceof CloudBudgetError) {
          failureCode = error.code
          unsettledCall = error.unsettledCall
        }
      })
      if (handle && sandbox.measure) {
        try { meter.record(await sandbox.measure(handle)) } catch { meter.record(null) }
      }
      try { if (handle) await trace.step('container_release',()=>sandbox.release(handle!)) }
      catch { summary = undefined; failureCode = 'SANDBOX_RELEASE_FAILED' }
      clearInterval(heartbeat)
      clearTimeout(timer)
      await pending
    }
    if (lost) return this.emit(lost, job.id)
    const compute = meter.finish(handle ? handle.startMode ?? 'local' : 'unavailable')
    try {
      if (summary) {
        Object.assign(summary, trace.summary(), { compute })
        await queue.completeExecutionJob({ ...fence, resultSummary: summary, resultDigest: await digestExecutionJson(summary) })
        return this.emit('completed', job.id)
      }
      const failed = await queue.failExecutionJob({ ...fence, errorCode: failureCode, errorMessage: 'Worker execution did not complete',
        resultSummary: { ...failureEvidence, ...trace.summary('error'), compute, toolTimeoutDecisions, ...(unsettledCall && { unsettledCall }) },
        retryable: failureCode === 'WORKER_STOPPED' && !unsettledCall && !toolTimeoutDecisions.some(d => d.action === 'probe_or_confirm') })
      return this.emit(failed.status === 'queued' ? 'requeued' : 'failed', job.id)
    } catch (error) {
      if (isFenced(error)) return this.emit('fenced', job.id)
      throw error
    }
  }
  runReconcileOnce(now = new Date()) {
    const filter = this.options.filter
    const orgs = filter?.orgId ? [filter.orgId].filter(org => !filter.allowedOrgIds || filter.allowedOrgIds.includes(org)) : filter?.allowedOrgIds
    return this.options.queue.reconcileExpiredLeases(now, orgs)
  }
  start({ reconcile = true } = {}) {
    if (this.service) return
    this.service = new AbortController()
    const signal = this.service.signal
    const loop = async (work: () => Promise<unknown>, interval: number) => {
      while (!signal.aborted) {
        try { await work() } catch { if (!signal.aborted) this.emit('worker_error') }
        if (signal.aborted) break
        await new Promise<void>(resolve => {
          const wake = () => { clearTimeout(timer); signal.removeEventListener('abort', wake); resolve() }
          const timer = setTimeout(wake, interval)
          signal.addEventListener('abort', wake, { once: true })
        })
      }
    }
    const active = new Set<Promise<void>>()
    const fill = async () => {
      const free = this.maxConcurrency - active.size
      if (!free) return
      const { queue, filter, sandbox } = this.options
      const demand = await queue.claimableExecutionJobs!({ ...filter, sandboxMode: sandbox.kind })
      // Claim sequentially so a burst does not contend for the same tenant lock.
      // Reducing demand prevents new claims. It never interrupts a running job.
      for (let i = 0; i < Math.min(free, demand) && !signal.aborted; i++) {
        const claim = await this.claim(signal)
        if (!claim) break
        const task = this.execute(claim, signal).then(() => {}, () => {
          if (!signal.aborted) this.emit('worker_error')
        }).finally(() => active.delete(task))
        active.add(task)
      }
    }
    const work = loop(this.maxConcurrency === 1 ? () => this.runOnce(signal) : fill, this.pollMs)
      .then(async () => { await Promise.all(active) })
    this.loops = Promise.all([work, ...(reconcile ? [loop(() => this.runReconcileOnce(), this.reconcileMs)] : [])])
  }
  async stop() {
    this.service?.abort()
    await this.loops
    this.service = undefined
    this.loops = undefined
  }
}
