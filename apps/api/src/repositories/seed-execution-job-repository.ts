import { lessonHistory, requireDelivery, reviewChange, type HistoryQuery, type LessonReview } from './delivery-lessons'
import { summarizeUsage, usageEvents, usageLimit, type UsageScope, type Attempt } from './execution-usage'
import { randomUUID } from 'node:crypto'
import {
  ExecutionJobError, resolveOrCreateTraceId, deliveryHistoryLimit, verifiedReference, type ExecutionJob, type ExecutionJobEvent,
  type ExecutionObject, type ExecutionJobFilter, type EnqueueExecutionJobInput, type ExecutionEventType,
  type CompleteExecutionJobInput, type FailExecutionJobInput, type LeaseReconciliation,
} from '@ai-devflow/shared'
import {
  attemptDetail, completionFields, failureFields, prepareEnqueue, replayJob, validateFence, validateLease,
  validateLeaseDuration, parseJobListFilter, type ExecutionJobListFilter, type ExecutionJobRepository,
} from './execution-job-repository'

interface SeedOptions {
  projectExists(orgId: string, projectId: string): boolean | Promise<boolean>
  workRequestExists?(orgId: string, projectId: string, workRequestId: string): boolean | Promise<boolean>
  now?: () => Date
}

export class SeedExecutionJobRepository implements ExecutionJobRepository {
  private readonly jobs = new Map<string, ExecutionJob>()
  private readonly keys = new Map<string, string>()
  private readonly events: ExecutionJobEvent[] = []
  private readonly now: () => Date
  constructor(private readonly options: SeedOptions) { this.now = options.now ?? (() => new Date()) }

  private lastReview(jobId:string) {
    for (let i=this.events.length - 1; i>=0; i--) {
      const row = this.events[i]!
      if (row.jobId === jobId && (row.eventType === 'lesson_quarantined' || row.eventType === 'lesson_restored')) return row
    }
  }

  async reviewLesson(input:LessonReview) {
    const job = this.jobs.get(input.jobId)
    if (!job || job.orgId !== input.orgId || job.projectId !== input.projectId) throw new ExecutionJobError('NOT_FOUND')
    if (!await verifiedReference(job)) throw new ExecutionJobError('INVALID_STATE')
    const detail = reviewChange(input,this.lastReview(job.id))
    this.record(job,detail.quarantined ? 'lesson_quarantined' : 'lesson_restored',null,this.now(),detail)
    return detail
  }

  async deliveryHistory(input:HistoryQuery) {
    validateFence(input,'settlement')
    const job = this.leased(input.jobId,input.workerId,input.leaseEpoch,this.now(),input.inputDigest)
    if (job.orgId !== input.orgId || job.projectId !== input.projectId) throw new ExecutionJobError('FENCED')
    requireDelivery(job)
    return lessonHistory([...this.jobs.values()].filter(row => row.orgId === input.orgId && row.projectId === input.projectId &&
      row.status === 'completed' && row.executorKind === 'native' && row.sandboxMode === 'docker' && row.payload.deliveryDigest)
      .sort((a,b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id)).slice(0,deliveryHistoryLimit)
      .map(row=>({job:row, quarantined:this.lastReview(row.id)?.eventType === 'lesson_quarantined'})))
  }

  async executionUsage(scope: UsageScope) {
    const actors = new Map<string, string | null>()
    for (const e of this.events) {
      if (e.eventType !== 'enqueued' || e.orgId !== scope.orgId || this.jobs.get(e.jobId)?.projectId !== scope.projectId) continue
      const actor = typeof e.detail.submittedBy === 'string' ? e.detail.submittedBy : null
      if (!scope.userId || scope.userId === actor) actors.set(e.jobId, actor)
    }
    const attempts: Attempt[] = []
    for (let i = this.events.length - 1; i >= 0 && attempts.length <= usageLimit; i--) {
      const event = this.events[i]!
      if (actors.has(event.jobId) && usageEvents.includes(event.eventType))
        attempts.push({ actor: actors.get(event.jobId)!, compute: event.detail.compute })
    }
    return summarizeUsage(scope, attempts)
  }

  async listExecutionJobs(input: ExecutionJobListFilter) {
    const filter = parseJobListFilter(input)
    if (filter.projectId && !await this.options.projectExists(filter.orgId, filter.projectId)) throw new ExecutionJobError('FORBIDDEN')
    const jobs = [...this.jobs.values()].filter(job => job.orgId === filter.orgId &&
      (!filter.projectId || job.projectId === filter.projectId) && (!filter.status || job.status === filter.status) &&
      (!filter.allowedProjectIds || filter.allowedProjectIds.includes(job.projectId)))
    jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
    return structuredClone(jobs.slice(filter.offset, filter.offset + filter.limit))
  }

  private record(job: ExecutionJob, eventType: ExecutionEventType, workerId: string | null, now: Date, detail: ExecutionObject = {}) {
    this.events.push({ id: String(this.events.length + 1), jobId: job.id, orgId: job.orgId, eventType,
      leaseEpoch: job.leaseEpoch, workerId, detail: job.traceId ? {...detail,traceId:job.traceId}:detail, createdAt: now.toISOString() })
  }

  async enqueueExecutionJob(input: EnqueueExecutionJobInput, submittedBy?: string, traceId?:string) {
    const { parsed, digestMismatch } = await prepareEnqueue(input)
    if (!await this.options.projectExists(parsed.orgId, parsed.projectId) ||
        (parsed.workRequestId && !await this.options.workRequestExists?.(parsed.orgId, parsed.projectId, parsed.workRequestId))) {
      throw new ExecutionJobError('FORBIDDEN')
    }
    const key = JSON.stringify([parsed.orgId, parsed.idempotencyKey])
    const existing = this.keys.get(key)
    if (existing) return replayJob(structuredClone(this.jobs.get(existing)!), parsed, digestMismatch)
    if (digestMismatch) throw new ExecutionJobError('INVALID_INPUT')
    const now = this.now()
    const job: ExecutionJob = { ...parsed,...(traceId && {traceId:resolveOrCreateTraceId(traceId)}), id: randomUUID(), status: 'queued', attemptCount: 0, leaseEpoch: 0,
      leaseOwner: null, leaseExpiresAt: null, resultSummary: null, resultDigest: null, failureCode: null,
      failureMessage: null, createdAt: now.toISOString(), updatedAt: now.toISOString() }
    this.keys.set(key, job.id)
    this.jobs.set(job.id, job)
    this.record(job, 'enqueued', null, now, submittedBy ? { submittedBy } : {})
    return { job: structuredClone(job), created: true }
  }

  private candidates(filter: ExecutionJobFilter) {
    return [...this.jobs.values()].filter(job => job.status === 'queued' &&
      (filter.orgId === undefined || filter.orgId === job.orgId) &&
      (filter.projectId === undefined || filter.projectId === job.projectId) &&
      (filter.sandboxMode === undefined || filter.sandboxMode === job.sandboxMode) &&
      (filter.executorKind === undefined || filter.executorKind === job.executorKind) &&
      (!filter.excludeDelivery || job.payload.deliveryDigest === undefined) &&
      (!filter.allowedOrgIds || filter.allowedOrgIds.includes(job.orgId)))
  }

  async claimableExecutionJobs(filter: ExecutionJobFilter) {
    return Math.min(32, this.candidates(filter).length)
  }

  async claimNextExecutionJob(workerId: string, leaseDurationMs: number, filter: ExecutionJobFilter = {}) {
    validateLease(workerId, leaseDurationMs)
    const job = this.candidates(filter).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0]
    if (!job) return null
    const now = this.now()
    job.status = 'leased'
    job.leaseEpoch++
    job.attemptCount++
    job.leaseOwner = workerId
    job.leaseExpiresAt = new Date(now.getTime() + leaseDurationMs).toISOString()
    job.updatedAt = now.toISOString()
    job.failureCode = job.failureMessage = job.resultSummary = null
    this.record(job, 'claimed', workerId, now)
    return structuredClone(job)
  }

  private leased(id: string, worker: string, epoch: number, now: Date, digest: string | null) {
    const job = this.jobs.get(id)
    if (!job) throw new ExecutionJobError('NOT_FOUND')
    if (job.status !== 'leased' || job.leaseOwner !== worker || job.leaseEpoch !== epoch ||
        (digest !== null && job.inputDigest !== digest) || Date.parse(job.leaseExpiresAt!) <= now.getTime()) {
      this.record(job, 'fenced_rejection', worker, now, { submittedEpoch: epoch })
      throw new ExecutionJobError('FENCED')
    }
    return job
  }

  async heartbeatExecutionJob(id: string, worker: string, epoch: number, duration: number, now = this.now()) {
    validateFence({ jobId: id, workerId: worker, leaseEpoch: epoch }, 'heartbeat')
    validateLeaseDuration(duration)
    const job = this.leased(id, worker, epoch, now, null)
    job.leaseExpiresAt = new Date(Math.max(Date.parse(job.leaseExpiresAt!), now.getTime() + duration)).toISOString()
    job.updatedAt = now.toISOString()
    this.record(job, 'heartbeat', worker, now)
    return structuredClone(job)
  }

  async reconcileExpiredLeases(now: Date, allowedOrgIds?: readonly string[]) {
    const report: LeaseReconciliation = { requeuedJobIds: [], timedOutJobIds: [], processedCount: 0 }
    for (const job of this.jobs.values()) {
      if (job.status !== 'leased' || Date.parse(job.leaseExpiresAt!) > now.getTime() ||
          (allowedOrgIds && !allowedOrgIds.includes(job.orgId))) continue
      const worker = job.leaseOwner
      const exhausted = job.attemptCount >= job.maxAttempts
      job.status = exhausted ? 'failed_timeout' : 'queued'
      job.leaseExpiresAt = job.leaseOwner = null
      job.updatedAt = now.toISOString()
      if (exhausted) {
        job.failureCode = 'LEASE_EXPIRED'
        job.failureMessage = 'Lease expired on final attempt'
        report.timedOutJobIds.push(job.id)
      } else report.requeuedJobIds.push(job.id)
      this.record(job, exhausted ? 'failed_timeout' : 'requeued_expired', worker, now)
      report.processedCount++
    }
    return report
  }

  async completeExecutionJob(input: CompleteExecutionJobInput) {
    validateFence(input, 'settlement')
    const now = input.now ?? this.now()
    const fields = completionFields(input)
    const detail = attemptDetail(fields.resultSummary)
    const job = this.leased(input.jobId, input.workerId, input.leaseEpoch, now, input.inputDigest)
    Object.assign(job, fields, { status: 'completed', leaseOwner: null, leaseExpiresAt: null, updatedAt: now.toISOString() })
    this.record(job, 'completed', input.workerId, now, detail)
    return structuredClone(job)
  }

  async failExecutionJob(input: FailExecutionJobInput) {
    validateFence(input, 'settlement')
    const now = input.now ?? this.now()
    const fields = failureFields(input)
    const detail = attemptDetail(fields.resultSummary)
    const job = this.leased(input.jobId, input.workerId, input.leaseEpoch, now, input.inputDigest)
    const retry = input.retryable && job.attemptCount < job.maxAttempts
    Object.assign(job, fields, { status: retry ? 'queued' : 'failed', leaseOwner: null, leaseExpiresAt: null, updatedAt: now.toISOString() })
    this.record(job, retry ? 'requeued_failure' : 'failed', input.workerId, now, detail)
    return structuredClone(job)
  }

  async getExecutionJob(id: string, orgId?: string) {
    const job = this.jobs.get(id)
    return job && (orgId === undefined || job.orgId === orgId) ? structuredClone(job) : null
  }

  async listExecutionJobEvents(id: string, orgId?: string) {
    return structuredClone(this.events.filter(event => event.jobId === id && (orgId === undefined || event.orgId === orgId)))
  }
}
