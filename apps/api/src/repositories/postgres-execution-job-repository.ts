import { lessonHistory, requireDelivery, reviewChange, type HistoryQuery, type LessonReview } from './delivery-lessons'
import { summarizeUsage, usageEvents, usageLimit, type UsageScope, type Attempt } from './execution-usage'
import { randomUUID } from 'node:crypto'
import {
  ExecutionJobError, resolveOrCreateTraceId, deliveryHistoryLimit, verifiedReference, isTenantIdentifier, type CompleteExecutionJobInput, type EnqueueExecutionJobInput,
  type ExecutionEventType, type ExecutionJob, type ExecutionJobEvent, type ExecutionJobFilter, type ExecutionObject,
  type FailExecutionJobInput, type LeaseReconciliation,
} from '@ai-devflow/shared'
import type { TeamDbRepositoryClient } from '../db/client'
import { admitExecution, claimableExecutionJobs, takeExecutionTurn } from './execution-queue-policy'
import { withTenantTransaction } from '../db/tenant-context'
import { withTeamDbTransaction, type TeamDbTransactionClient } from '../db/transaction'
import {
  attemptDetail, completionFields, failureFields, prepareEnqueue, replayJob, validateFence, validateLease,
  validateLeaseDuration, parseJobListFilter, type ExecutionJobListFilter, type ExecutionJobRepository,
} from './execution-job-repository'

const hasPossibleCharge = `(untracked_model_epoch IS NOT DISTINCT FROM lease_epoch OR EXISTS (SELECT 1 FROM execution_model_dispatches d WHERE
  d.job_id=execution_jobs.id AND d.lease_epoch=execution_jobs.lease_epoch AND d.state<>'not_sent'))`
const reviewMessage = 'A model request may have incurred a charge. Check the call ledger before resubmitting.'
const columns = `id, trace_id AS "traceId", org_id AS "orgId", project_id AS "projectId", work_request_id AS "workRequestId",
  idempotency_key AS "idempotencyKey", executor_kind AS "executorKind", sandbox_mode AS "sandboxMode",
  status, lease_epoch AS "leaseEpoch", lease_owner AS "leaseOwner", lease_expires_at AS "leaseExpiresAt",
  input_digest AS "inputDigest", payload_json AS payload, result_digest AS "resultDigest",
  result_summary_json AS "resultSummary", failure_code AS "failureCode", failure_message AS "failureMessage",
  attempt_count AS "attemptCount", max_attempts AS "maxAttempts", created_at AS "createdAt", updated_at AS "updatedAt"`

type JobRow = Omit<ExecutionJob, 'traceId' | 'leaseExpiresAt' | 'updatedAt' | 'createdAt'> & {
  traceId:string|null; leaseExpiresAt: Date | null; updatedAt: Date; createdAt: Date
}
function fromRow(row: JobRow): ExecutionJob {
  const {traceId,...data}=row
  return { ...data, ...(traceId && {traceId}), createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    leaseExpiresAt: row.leaseExpiresAt?.toISOString() ?? null }
}
function latestDispatch(db:TeamDbTransactionClient,job:JobRow){
  return db.query<{id:string}>(`SELECT call_id AS id FROM execution_model_dispatches
    WHERE job_id=$1 AND lease_epoch=$2 AND state<>'not_sent' ORDER BY created_at DESC LIMIT 1`,[job.id,job.leaseEpoch])
}
async function record(db: TeamDbTransactionClient, job: JobRow, event: ExecutionEventType, workerId: string | null, detail: ExecutionObject = {}) {
  await db.query(`INSERT INTO execution_job_events (job_id, org_id, event_type, lease_epoch, worker_id, detail_json)
    VALUES ($1,$2,$3,$4,$5,$6)`, [job.id, job.orgId, event, job.leaseEpoch, workerId, JSON.stringify(job.traceId ? {...detail,traceId:job.traceId}:detail)])
}
export class PostgresExecutionJobRepository implements ExecutionJobRepository {
  constructor(private readonly db: TeamDbRepositoryClient) {}

  async reviewLesson(input:LessonReview) {
    return withTenantTransaction(this.db,input.orgId,async tx => {
      // Serialize corrections even when the job has no review events yet.
      const [job] = await tx.query<JobRow>(`SELECT ${columns} FROM execution_jobs
        WHERE id=$1 AND org_id=$2 AND project_id=$3 FOR UPDATE`,[input.jobId,input.orgId,input.projectId])
      if (!job) throw new ExecutionJobError('NOT_FOUND')
      if (!await verifiedReference(fromRow(job))) throw new ExecutionJobError('INVALID_STATE')
      const [last] = await tx.query<Pick<ExecutionJobEvent,'eventType'|'detail'>>(`
        SELECT event_type AS "eventType",detail_json AS detail FROM execution_job_events
        WHERE job_id=$1 AND org_id=$2 AND event_type IN ('lesson_quarantined','lesson_restored')
        ORDER BY id DESC LIMIT 1`,[job.id,job.orgId])
      const detail = reviewChange(input,last)
      await record(tx,job,detail.quarantined ? 'lesson_quarantined' : 'lesson_restored',null,detail)
      return detail
    })
  }

  async deliveryHistory(input:HistoryQuery) {
    validateFence(input,'settlement')
    const rows = await withTenantTransaction(this.db,input.orgId,async tx => {
      const [job] = await tx.query<JobRow>(`SELECT ${columns} FROM execution_jobs
        WHERE id=$1 AND org_id=$2 AND project_id=$3 FOR SHARE`,[input.jobId,input.orgId,input.projectId])
      const [clock] = await tx.query<{now:Date}>('SELECT clock_timestamp() AS now')
      if (!job || job.status !== 'leased' || job.leaseOwner !== input.workerId || job.leaseEpoch !== input.leaseEpoch ||
          job.inputDigest !== input.inputDigest || !job.leaseExpiresAt || job.leaseExpiresAt <= clock!.now)
        throw new ExecutionJobError('FENCED')
      requireDelivery(fromRow(job))
      return tx.query<JobRow & {quarantined:boolean}>(`SELECT ${columns},
        COALESCE((SELECT e.event_type='lesson_quarantined' FROM execution_job_events e
          WHERE e.job_id=j.id AND e.org_id=j.org_id AND e.event_type IN ('lesson_quarantined','lesson_restored')
          ORDER BY e.id DESC LIMIT 1),false) AS quarantined
        FROM execution_jobs j WHERE org_id=$1 AND project_id=$2 AND status='completed'
        AND executor_kind='native' AND sandbox_mode='docker' AND payload_json ? 'deliveryDigest'
        ORDER BY updated_at DESC,id DESC LIMIT $3`,[job.orgId,job.projectId,deliveryHistoryLimit])
    })
    return lessonHistory(rows.map(row=>({ job:fromRow(row),quarantined:row.quarantined })))
  }

  async executionUsage(scope: UsageScope) {
    return withTenantTransaction(this.db, scope.orgId, async tx => {
      const rows = await tx.query<Attempt>(`
        SELECT origin.detail_json->>'submittedBy' AS actor, e.detail_json->'compute' AS compute
        FROM execution_job_events e JOIN execution_jobs j ON j.id=e.job_id AND j.org_id=e.org_id
        JOIN execution_job_events origin ON origin.job_id=j.id AND origin.org_id=j.org_id AND origin.event_type='enqueued'
        WHERE e.org_id=$1 AND j.project_id=$2 AND e.event_type=ANY($3::text[])
          AND ($4::text IS NULL OR origin.detail_json->>'submittedBy'=$4)
        ORDER BY e.id DESC LIMIT $5`, [scope.orgId, scope.projectId, usageEvents, scope.userId ?? null, usageLimit + 1])
      return summarizeUsage(scope, rows)
    })
  }

  async listExecutionJobs(input: ExecutionJobListFilter) {
    const f = parseJobListFilter(input)
    return withTenantTransaction(this.db, f.orgId, async tx => {
      if (f.projectId) {
        const [project] = await tx.query('SELECT 1 FROM projects WHERE organization_id=$1 AND id=$2', [f.orgId, f.projectId])
        if (!project) throw new ExecutionJobError('FORBIDDEN')
      }
      const rows = await tx.query<JobRow>(`SELECT ${columns} FROM execution_jobs WHERE org_id=$1
        AND ($2::text IS NULL OR project_id=$2) AND ($3::text IS NULL OR status=$3)
        AND ($4::text[] IS NULL OR project_id=ANY($4))
        ORDER BY created_at DESC, id DESC LIMIT $5 OFFSET $6`,
        [f.orgId, f.projectId ?? null, f.status ?? null, f.allowedProjectIds ?? null, f.limit, f.offset])
      return rows.map(fromRow)
    })
  }

  async enqueueExecutionJob(input: EnqueueExecutionJobInput, submittedBy?: string, traceId?:string) {
    const { parsed: p, digestMismatch } = await prepareEnqueue(input)
    if (!isTenantIdentifier(p.orgId)) throw new ExecutionJobError('FORBIDDEN')
    try {
      return await withTenantTransaction(this.db, p.orgId, async db => {
        const [scope] = await db.query(`SELECT 1 FROM projects WHERE id=$2 AND organization_id=$1 AND
          ($3::text IS NULL OR EXISTS (SELECT 1 FROM work_requests WHERE id=$3 AND organization_id=$1 AND project_id=$2))`,
          [p.orgId, p.projectId, p.workRequestId])
        if (!scope) throw new ExecutionJobError('FORBIDDEN')
        const [row] = await db.query<JobRow>(`INSERT INTO execution_jobs
          (id, org_id, project_id, work_request_id, idempotency_key, executor_kind, sandbox_mode, input_digest, payload_json, max_attempts, trace_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (org_id, idempotency_key) DO NOTHING RETURNING ${columns}`,
          [randomUUID(), p.orgId, p.projectId, p.workRequestId, p.idempotencyKey, p.executorKind, p.sandboxMode,
            p.inputDigest, JSON.stringify(p.payload), p.maxAttempts,resolveOrCreateTraceId(traceId)])
        if (!row) {
          const [existing] = await db.query<JobRow>(`SELECT ${columns} FROM execution_jobs WHERE org_id=$1 AND idempotency_key=$2`, [p.orgId, p.idempotencyKey])
          return replayJob(fromRow(existing!), p, digestMismatch)
        }
        if (digestMismatch) throw new ExecutionJobError('INVALID_INPUT')
        await admitExecution(db, p.orgId)
        await record(db, row, 'enqueued', null, submittedBy ? { submittedBy } : {})
        return { job: fromRow(row), created: true }
      })
    } catch (error) {
      if ((error as { code?: string })?.code === '23503') throw new ExecutionJobError('FORBIDDEN')
      throw error
    }
  }

  claimableExecutionJobs(filter: ExecutionJobFilter, worker?:string) {
    return claimableExecutionJobs(this.db, filter,worker)
  }

  async claimNextExecutionJob(worker: string, duration: number, filter: ExecutionJobFilter = {}) {
    validateLease(worker, duration)
    return withTeamDbTransaction(this.db, async db => {
      const candidate = await takeExecutionTurn(db, filter,worker)
      if (!candidate) return null
      const [row] = await db.query<JobRow>(`UPDATE execution_jobs SET status = 'leased', lease_epoch = lease_epoch + 1,
        attempt_count = attempt_count + 1, trace_id=COALESCE(trace_id,gen_random_uuid()::text), lease_owner=$2, lease_expires_at=clock_timestamp() + $3 * interval '1 millisecond',
        updated_at=clock_timestamp(), failure_code=NULL, failure_message=NULL, result_summary_json=NULL
        WHERE id=$1 AND status='queued' RETURNING ${columns}`, [candidate.id, worker, duration])
      await record(db, row!, 'claimed', worker)
      return fromRow(row!)
    })
  }

  // Acquire the row lock before sampling the database clock. A waiter cannot use a
  // pre-lock timestamp to renew an expired lease. Commit rejection evidence before throwing.
  private async updateLease(id: string, worker: string, epoch: number, now: Date | undefined,
    setSql: string, extra: unknown[], event: ExecutionEventType, checkDigest: boolean) {
    const result = await withTeamDbTransaction(this.db, async db => {
      const [locked] = await db.query<JobRow>(`SELECT ${columns} FROM execution_jobs WHERE id=$1 FOR UPDATE`, [id])
      if (!locked) throw new ExecutionJobError('NOT_FOUND')
      if (event==='completed' && locked.status==='leased' && locked.leaseOwner===worker && locked.leaseEpoch===epoch) {
        const [unsettled] = await db.query("SELECT 1 FROM execution_model_dispatches WHERE job_id=$1 AND lease_epoch=$2 AND state='reserved' LIMIT 1",[id,epoch])
        if(unsettled) throw new ExecutionJobError('INVALID_STATE')
      }
      const time = 'COALESCE($4::timestamptz, clock_timestamp())'
      const [row] = await db.query<JobRow>(`UPDATE execution_jobs SET ${setSql}, updated_at=${time}
        WHERE id=$1 AND status='leased' AND lease_owner=$2 AND lease_epoch=$3
        AND lease_expires_at > ${time} ${checkDigest ? 'AND input_digest=$5' : ''} RETURNING ${columns}`,
        [id, worker, epoch, now ?? null, ...extra])
      if (!row) {
        await record(db, locked, 'fenced_rejection', worker, { submittedEpoch: epoch })
        return null
      }
      const detail = checkDigest ? attemptDetail(row.resultSummary) : {}
      const [dispatch] = row.failureCode==='MODEL_REVIEW_REQUIRED' ? await latestDispatch(db, row) : []
      await record(db, row, event === 'failed' && row.status === 'queued' ? 'requeued_failure' : event, worker,
        dispatch ? {...detail,reviewCallId:dispatch.id} : detail)
      return fromRow(row)
    })
    if (!result) throw new ExecutionJobError('FENCED')
    return result
  }

  async heartbeatExecutionJob(id: string, worker: string, epoch: number, duration: number, now?: Date) {
    validateFence({ jobId: id, workerId: worker, leaseEpoch: epoch }, 'heartbeat')
    validateLeaseDuration(duration)
    return this.updateLease(id, worker, epoch, now,
      "lease_expires_at=GREATEST(lease_expires_at, COALESCE($4::timestamptz, clock_timestamp()) + $5 * interval '1 millisecond')",
      [duration], 'heartbeat', false)
  }

  async completeExecutionJob(input: CompleteExecutionJobInput) {
    validateFence(input, 'settlement')
    const fields = completionFields(input)
    return this.updateLease(input.jobId, input.workerId, input.leaseEpoch, input.now,
      "status='completed', lease_expires_at=NULL, lease_owner=NULL, result_digest=$6, result_summary_json=$7",
      [input.inputDigest, fields.resultDigest, JSON.stringify(fields.resultSummary)], 'completed', true)
  }

  async failExecutionJob(input: FailExecutionJobInput) {
    validateFence(input, 'settlement')
    const fields = failureFields(input)
    return this.updateLease(input.jobId, input.workerId, input.leaseEpoch, input.now,
      `status=CASE WHEN $8::boolean AND attempt_count < max_attempts AND NOT ${hasPossibleCharge} THEN 'queued' ELSE 'failed' END,
       lease_expires_at=NULL, lease_owner=NULL,
       failure_code=CASE WHEN $8 AND ${hasPossibleCharge} THEN 'MODEL_REVIEW_REQUIRED' ELSE $6 END,
       failure_message=CASE WHEN $8 AND ${hasPossibleCharge} THEN $10 ELSE $7 END, result_summary_json=$9`,
      [input.inputDigest, fields.failureCode, fields.failureMessage, input.retryable ?? false,
        fields.resultSummary && JSON.stringify(fields.resultSummary),reviewMessage], 'failed', true)
  }

  reconcileExpiredLeases(now: Date, allowedOrgIds?: readonly string[]) {
    return withTeamDbTransaction(this.db, async db => {
      const expired = await db.query<JobRow & {untracked:boolean}>(`SELECT ${columns},
        untracked_model_epoch IS NOT DISTINCT FROM lease_epoch AS untracked FROM execution_jobs WHERE status='leased'
        AND lease_expires_at <= LEAST($1::timestamptz, statement_timestamp()) AND ($2::text[] IS NULL OR org_id=ANY($2))
        ORDER BY lease_expires_at, id FOR UPDATE SKIP LOCKED LIMIT 128`, [now, allowedOrgIds ?? null])
      const report: LeaseReconciliation = { processedCount: expired.length, requeuedJobIds: [], timedOutJobIds: [] }
      for (const job of expired) {
        // Query after locking the job so an in-flight admission cannot escape this snapshot.
        const [dispatch] = job.executorKind==='native'?await latestDispatch(db, job):[]
        const review = job.untracked || !!dispatch
        const timeout = review || job.attemptCount >= job.maxAttempts
        await db.query(`UPDATE execution_jobs SET status=$2, lease_owner=NULL, lease_expires_at=NULL,
          updated_at=LEAST($3::timestamptz, statement_timestamp()), failure_code=$4, failure_message=$5 WHERE id=$1`,
          [job.id, timeout ? 'failed_timeout' : 'queued', now, review ? 'MODEL_REVIEW_REQUIRED' : timeout ? 'LEASE_EXPIRED' : null, review ? reviewMessage : timeout ? 'Lease expired on final attempt' : null])
        await record(db, job, timeout ? 'failed_timeout' : 'requeued_expired', job.leaseOwner, dispatch ? {reviewCallId:dispatch.id} : {})
        if (timeout) report.timedOutJobIds.push(job.id)
        else report.requeuedJobIds.push(job.id)
      }
      return report
    })
  }

  async getExecutionJob(id: string, orgId?: string) {
    const [row] = await this.db.query<JobRow>(`SELECT ${columns} FROM execution_jobs WHERE id=$1 AND ($2::text IS NULL OR org_id=$2)`, [id, orgId ?? null])
    return row ? fromRow(row) : null
  }

  async listExecutionJobEvents(id: string, orgId?: string) {
    const rows = await this.db.query<Omit<ExecutionJobEvent,'createdAt'> & {createdAt: Date}>(`SELECT id::text,
      job_id AS "jobId", org_id AS "orgId", event_type AS "eventType", lease_epoch AS "leaseEpoch",
      worker_id AS "workerId", detail_json AS detail, created_at AS "createdAt" FROM execution_job_events
      WHERE job_id=$1 AND ($2::text IS NULL OR org_id=$2) ORDER BY execution_job_events.id`, [id, orgId ?? null])
    return rows.map(row => ({ ...row, createdAt: row.createdAt.toISOString() }))
  }
}
