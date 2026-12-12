import { randomUUID } from 'node:crypto'
import {
  canonicalExecutionJson, digestExecutionJson, ExecutionJobError, executionObject, verifyExecutionJobPayload, type ExecutionJob,
  type ExecutionJobFilter, type ExecutionJobQueue, type ExecutionObject,
} from '@ai-devflow/shared'
import { mintRunToken, maxTokenLifetimeSeconds, type EgressScope } from '../proxy/run-token'
import { boundedInteger, type SandboxHandle, type SandboxProvider } from '../sandbox/sandbox-provider'
import { CloudBudgetError, type CloudBudgetClient, type LeaseBudgetClient } from './cloud-budget'
import { RunTrace } from './run-trace'

export interface TaskExecutionContext {
  trace?: RunTrace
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
  filter?: ExecutionJobFilter
  taskExecutor?(context: TaskExecutionContext): Promise<ExecutionObject>
  onEvent?(event: RunnerEvent): void
}
export interface RunnerEvent {
  outcome: 'idle' | 'completed' | 'failed' | 'requeued' | 'fenced' | 'lease_uncertain' | 'worker_error'
  jobId?: string
}
async function executeCommand({ job, sandbox, handle, signal, timeoutMs }: TaskExecutionContext): Promise<ExecutionObject> {
  const argv = job.payload.argv
  if (!Array.isArray(argv) || !argv.length || !argv.every((arg): arg is string => typeof arg === 'string')) throw new Error('Invalid command payload')
  const result = await sandbox.exec(handle, { argv, signal, timeoutMs })
  if (result.timedOut || result.exitCode !== 0) throw new Error('Sandbox command failed')
  return { ...result }
}
function raceAbort<T>(work: () => Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted()
  let abort: () => void
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  return Promise.race([Promise.resolve().then(work), interrupted]).finally(() => signal.removeEventListener('abort', abort))
}
function isFenced(error: unknown) { return error instanceof ExecutionJobError && error.code === 'FENCED' }

export class JobRunner {
  private readonly duration: number
  private readonly timeout: number
  private readonly pollMs: number
  private readonly reconcileMs: number
  private service: AbortController | undefined
  private loops: Promise<void[]> | undefined
  constructor(private readonly options: JobRunnerOptions) {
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
  async runOnce(stop?: AbortSignal): Promise<RunnerEvent> {
    const { queue, workerId, sandbox, proxyUrl } = this.options
    stop?.throwIfAborted()
    const traceId = randomUUID()
    const job = await queue.claimNextExecutionJob(workerId, this.duration, { ...this.options.filter, sandboxMode: sandbox.kind }, traceId)
    if (!job) return this.emit('idle')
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
    try {
      signal.throwIfAborted()
      if (job.sandboxMode !== sandbox.kind || !await verifyExecutionJobPayload(job)) throw new Error('Invalid claimed input')
      const workspacePath = await raceAbort(async () => this.options.workspaceFor(job), signal)
      const runToken = mintRunToken({ ...this.options.egressFor(job), orgId: job.orgId, projectId: job.projectId,
        runId: job.id, jti: randomUUID(), exp: Math.ceil((Date.now() + this.timeout) / 1000) + 1 }, this.options.signingSecret)
      // Budgeted native calls are host-dispatched. Sandbox commands do not need a model bearer.
      const env = { DEVFLOW_PROXY_URL: proxyUrl, ...(!budgetClient && { DEVFLOW_RUN_TOKEN: runToken }) }
      handle = await sandbox.acquire({ workspacePath, env, signal })
      const context: TaskExecutionContext = { job, sandbox, handle, signal, timeoutMs: this.timeout, runToken, proxyUrl,
        trace, toolTimeoutDecisions, ...(budgetClient && { budgetClient }),
        trackModelCall(call) { accounting = call } }
      const result = await raceAbort(() => (this.options.taskExecutor ?? executeCommand)(context), signal)
      const json = canonicalExecutionJson(result)
      summary = executionObject(JSON.parse(json.replaceAll(runToken, '[REDACTED]')))
    } catch (error) {
      if (stop?.aborted) failureCode = 'WORKER_STOPPED'
      else if (signal.aborted) failureCode = 'TASK_TIMEOUT'
      else if (error instanceof CloudBudgetError) failureCode = error.code
      else if (toolTimeoutDecisions.at(-1)?.retry === false) failureCode = 'TOOL_TIMEOUT_REQUIRES_VERIFICATION'
    } finally {
      await accounting?.catch(error => {
        if (error instanceof CloudBudgetError) failureCode = error.code
      })
      try { if (handle) await sandbox.release(handle) }
      catch { summary = undefined; failureCode = 'SANDBOX_RELEASE_FAILED' }
      clearInterval(heartbeat)
      clearTimeout(timer)
      await pending
    }
    if (lost) return this.emit(lost, job.id)
    try {
      if (summary) {
        Object.assign(summary, trace.summary())
        await queue.completeExecutionJob({ ...fence, resultSummary: summary, resultDigest: await digestExecutionJson(summary) })
        return this.emit('completed', job.id)
      }
      const failed = await queue.failExecutionJob({ ...fence, errorCode: failureCode, errorMessage: 'Worker execution did not complete',
        resultSummary: { ...trace.summary('error'), toolTimeoutDecisions },
        retryable: failureCode === 'WORKER_STOPPED' && !toolTimeoutDecisions.some(d => d.action === 'probe_or_confirm') })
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
  start() {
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
    this.loops = Promise.all([loop(() => this.runOnce(signal), this.pollMs), loop(() => this.runReconcileOnce(), this.reconcileMs)])
  }
  async stop() {
    this.service?.abort()
    await this.loops
    this.service = undefined
    this.loops = undefined
  }
}
