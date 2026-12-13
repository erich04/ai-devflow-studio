import { ExecutionJobError, type ExecutionJobFilter } from '@ai-devflow/shared'
import { jobClass, nodeAllowance } from './execution-node'
import type { TeamDbTransactionClient } from '../db/transaction'

// Only a newly inserted job pays. A denial rolls back the job, charge and event.
// Use a fresh READ COMMITTED snapshot *after* the lock. A concurrent enqueue
// may have committed while we waited. No replica clock participates in refill.
export async function admitExecution(db: TeamDbTransactionClient, orgId: string) {
  await db.query('INSERT INTO execution_queue_limits(org_id) VALUES($1) ON CONFLICT DO NOTHING', [orgId])
  await db.query('SELECT org_id FROM execution_queue_limits WHERE org_id=$1 FOR UPDATE', [orgId])
  const [decision] = await db.query<{ retry: number; full: boolean }>(
    `WITH budget AS (
      SELECT org_id, rate_per_minute, GREATEST(statement_timestamp(), refilled_at) AS sampled,
        LEAST(burst, tokens + rate_per_minute * GREATEST(0, EXTRACT(EPOCH FROM statement_timestamp()-refilled_at)) / 60) AS available
      FROM execution_queue_limits WHERE org_id=$1
    )
    UPDATE execution_queue_limits q SET tokens=GREATEST(0, b.available-1), refilled_at=b.sampled
    FROM budget b WHERE q.org_id=b.org_id
    RETURNING (SELECT count(*) FROM execution_jobs WHERE org_id=$1 AND status IN ('queued','leased')) > q.max_outstanding AS full,
      CEIL(GREATEST(0, 1-b.available) * 60 / b.rate_per_minute)::int AS retry`,
    [orgId],
  )
  if (!decision) throw new Error('Missing execution queue policy')
  if (decision.full) throw new ExecutionJobError('QUEUE_FULL', undefined, 5)
  if (decision.retry) throw new ExecutionJobError('QUEUE_RATE_LIMIT', undefined, decision.retry)
}

const matchesExecutor = `($2::text IS NULL OR project_id=$2)
  AND ($3::text IS NULL OR executor_kind=$3) AND ($4::text IS NULL OR sandbox_mode=$4)
  AND (NOT $7::boolean OR NOT (payload_json ? 'deliveryDigest'))
  AND (executor_kind<>'native' OR NOT EXISTS(
    SELECT FROM execution_model_routes r WHERE r.org_id=execution_jobs.org_id
    AND (r.policy_json->>'providerId' IS DISTINCT FROM $8::text OR r.policy_json->>'primaryModel' IS DISTINCT FROM $9::text)))
  AND ($6::text[] IS NULL OR (sandbox_mode='docker' AND (${jobClass})=ANY($6)))`

// Round-robin across eligible tenants, oldest matching job first within a tenant.
// Lock the tenant before the job to serialize the concurrency check across workers.
export async function takeExecutionTurn(db: TeamDbTransactionClient, filter: ExecutionJobFilter, worker: string) {
  const { classes, limit } = await nodeAllowance(db, worker, filter, true)
  if (!limit) return null
  const match = [filter.projectId ?? null, filter.executorKind ?? null, filter.sandboxMode ?? null]
  const [lane] = await db.query<{ org_id: string; max_active: number; managed_workers_only: boolean }>(
    `
    SELECT q.org_id, q.max_active, q.managed_workers_only FROM execution_queue_limits q
    CROSS JOIN LATERAL (
      SELECT id, created_at FROM execution_jobs
      WHERE org_id=q.org_id AND status='queued' AND ${matchesExecutor}
      ORDER BY created_at, id LIMIT 1
    ) head
    WHERE ($1::text IS NULL OR q.org_id=$1) AND ($5::text[] IS NULL OR q.org_id=ANY($5))
      AND (NOT q.managed_workers_only OR $6::text[] IS NOT NULL)
      AND (SELECT count(*) FROM execution_jobs WHERE org_id=q.org_id AND status='leased') < q.max_active
    ORDER BY q.last_claimed_at ASC NULLS FIRST, head.created_at, head.id
    FOR UPDATE OF q SKIP LOCKED LIMIT 1`,
    [
      filter.orgId ?? null,
      ...match,
      filter.allowedOrgIds ?? null,
      classes,
      filter.excludeDelivery ?? false,
      filter.modelCapability?.providerId ?? null,
      filter.modelCapability?.model ?? null,
    ],
  )
  if (!lane || (lane.managed_workers_only && !classes)) return null
  // The first SELECT can have started before a previous owner committed.
  // Check both eligibility and capacity again with the lock held.
  const [job] = await db.query<{ id: string }>(
    `SELECT id FROM execution_jobs
    WHERE status = 'queued' AND org_id=$1 AND ${matchesExecutor}
      AND (SELECT count(*) FROM execution_jobs WHERE org_id=$1 AND status='leased') < $5
    ORDER BY created_at ASC, id ASC FOR UPDATE SKIP LOCKED LIMIT 1`,
    [
      lane.org_id,
      ...match,
      lane.max_active,
      classes,
      filter.excludeDelivery ?? false,
      filter.modelCapability?.providerId ?? null,
      filter.modelCapability?.model ?? null,
    ],
  )
  if (!job) return null
  await db.query('UPDATE execution_queue_limits SET last_claimed_at=clock_timestamp() WHERE org_id=$1', [lane.org_id])
  return job
}

// Only look ahead as far as a single poll can consume, even on a long queue.
export async function claimableExecutionJobs(db: TeamDbTransactionClient, filter: ExecutionJobFilter, worker?: string) {
  const { classes, limit } = await nodeAllowance(db, worker, filter, false)
  if (!limit) return 0
  const [state] = await db.query<{ claimable: number }>(
    `
    SELECT LEAST(32, COALESCE(sum(LEAST(
      GREATEST(0, q.max_active - (SELECT count(*) FROM execution_jobs WHERE org_id=q.org_id AND status='leased')),
      (SELECT count(*) FROM (SELECT 1 FROM execution_jobs WHERE org_id=q.org_id AND status='queued'
        AND ${matchesExecutor} LIMIT 32) ready)
    )), 0))::int AS claimable
    FROM execution_queue_limits q WHERE ($1::text IS NULL OR q.org_id=$1)
      AND ($5::text[] IS NULL OR q.org_id=ANY($5))
      AND (NOT q.managed_workers_only OR $6::text[] IS NOT NULL)`,
    [
      filter.orgId ?? null,
      filter.projectId ?? null,
      filter.executorKind ?? null,
      filter.sandboxMode ?? null,
      filter.allowedOrgIds ?? null,
      classes,
      filter.excludeDelivery ?? false,
      filter.modelCapability?.providerId ?? null,
      filter.modelCapability?.model ?? null,
    ],
  )
  return Math.min(limit, state!.claimable)
}
