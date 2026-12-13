import {
  ExecutionJobError,
  executionJobBudgetActor,
  type ExecutionObject,
  type ModelCallQuote,
  type ModelCallSettlement,
} from '@ai-devflow/shared'
import type { TeamDbTransactionClient } from '../db/transaction'
import { holdProbe, reportOutcome, type RouteBinding } from './model-gateway'
import { lockActiveProjectAccess } from './organization-repository'
import type { TeamRepositorySyncContext, WorkerModelLease } from './team-repository'

// Project access, lease ownership and cost admission must agree at commit.
// Always take the same locks after the tenant quota & project budget locks.
export async function lockWorkerCharge(
  tx: TeamDbTransactionClient,
  lease: WorkerModelLease,
  context: TeamRepositorySyncContext,
  projectId: string,
  reserving: boolean,
) {
  const { organizationId: orgId, userId } = context
  if (reserving && !(await lockActiveProjectAccess(tx, orgId, projectId, userId)))
    throw new ExecutionJobError('FORBIDDEN')
  const [job] = await tx.query<{ payload: ExecutionObject; inputDigest: string }>(
    `
   SELECT payload_json AS payload,input_digest AS "inputDigest" FROM execution_jobs
   WHERE id=$1 AND org_id=$2 AND project_id=$3 AND executor_kind='native'
     AND status='leased' AND lease_owner=$4 AND lease_epoch=$5 FOR UPDATE`,
    [lease.jobId, orgId, projectId, lease.workerId, lease.leaseEpoch],
  )
  if (!job || (await executionJobBudgetActor(job)) !== userId) throw new ExecutionJobError('FENCED')
  await checkExpiry(tx, lease)
}

async function checkExpiry(tx: TeamDbTransactionClient, lease: WorkerModelLease) {
  const [alive] = await tx.query('SELECT 1 FROM execution_jobs WHERE id=$1 AND lease_expires_at>clock_timestamp()', [
    lease.jobId,
  ])
  if (!alive) throw new ExecutionJobError('FENCED')
}

export async function reserveDispatch(
  tx: TeamDbTransactionClient,
  lease: WorkerModelLease,
  orgId: string,
  quote: ModelCallQuote,
  binding: RouteBinding | null,
) {
  if (binding) await holdProbe(tx, orgId, quote.id, binding)
  await tx.query(
    'INSERT INTO execution_model_dispatches (call_id,job_id,org_id,lease_epoch,route_json) VALUES ($1,$2,$3,$4,$5)',
    [quote.id, lease.jobId, orgId, lease.leaseEpoch, binding ? JSON.stringify(binding) : null],
  )
  // Admission can wait for locks or policy reads. Expiry here rolls back both rows.
  await checkExpiry(tx, lease)
}

export async function settleDispatch(
  tx: TeamDbTransactionClient,
  lease: WorkerModelLease,
  orgId: string,
  input: ModelCallSettlement,
) {
  // Pre-migration attempts have no linkage. Their own ledger settlement is still valid.
  const outcome = lease.gatewayOutcome ?? 'ignored'
  const [row] = await tx.query<{ route_json: RouteBinding | null }>(
    `UPDATE execution_model_dispatches SET state=$1,settled_at=clock_timestamp(),outcome=CASE WHEN route_json IS NULL THEN NULL ELSE $6 END
    WHERE call_id=$2 AND org_id=$3 AND job_id=$4 AND lease_epoch=$5 AND state='reserved' RETURNING route_json`,
    [input.state, input.id, orgId, lease.jobId, lease.leaseEpoch, outcome],
  )
  if (row?.route_json) await reportOutcome(tx, orgId, input, row.route_json, outcome)
  await checkExpiry(tx, lease)
}
