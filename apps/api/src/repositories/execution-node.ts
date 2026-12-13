import type { ExecutionJobFilter } from '@ai-devflow/shared'
import type { TeamDbTransactionClient } from '../db/transaction'

// These are peak simultaneous Docker envelopes. The ephemeral candidate
// uses two 64 MiB tmpfs mounts. Delivery also holds one serial read-only
// verifier with its own 64 MiB /tmp. Operator budgets exclude host overhead,
// browser processes and any pre-warmed pool.
export const envelopes = {
  command: { cpuMillis: 1000, memoryMiB: 512, scratchMiB: 128 },
  native: { cpuMillis: 1000, memoryMiB: 512, scratchMiB: 128 },
  delivery: { cpuMillis: 2000, memoryMiB: 1024, scratchMiB: 192 },
} as const
export type WorkloadClass = keyof typeof envelopes
export interface WorkerNode {
  workerId: string
  cpuMillis: number
  memoryMiB: number
  scratchMiB: number
  maxLeases: number
  allowCommand: boolean
  allowNative: boolean
  allowDelivery: boolean
  draining: boolean
}
export const nodeColumns = `worker_id AS "workerId", cpu_millis AS "cpuMillis", memory_mib AS "memoryMiB",
scratch_mib AS "scratchMiB", max_leases AS "maxLeases", allow_command AS "allowCommand",
allow_native AS "allowNative", allow_delivery AS "allowDelivery", draining`
export const jobClass = `CASE WHEN executor_kind='native' AND payload_json ? 'deliveryDigest'
 THEN 'delivery' ELSE executor_kind END`

export function availableCapacity(node: WorkerNode, active: number, deliveries: number) {
  const used = active - deliveries
  const free = {
    leases: node.maxLeases - active,
    cpuMillis: node.cpuMillis - used * envelopes.native.cpuMillis - deliveries * envelopes.delivery.cpuMillis,
    memoryMiB: node.memoryMiB - used * envelopes.native.memoryMiB - deliveries * envelopes.delivery.memoryMiB,
    scratchMiB: node.scratchMiB - used * envelopes.native.scratchMiB - deliveries * envelopes.delivery.scratchMiB,
  }
  function slots(type: WorkloadClass, enabled: boolean) {
    const need = envelopes[type]
    return !enabled || node.draining
      ? 0
      : Math.max(
          0,
          Math.min(
            free.leases,
            Math.floor(free.cpuMillis / need.cpuMillis),
            Math.floor(free.memoryMiB / need.memoryMiB),
            Math.floor(free.scratchMiB / need.scratchMiB),
          ),
        )
  }
  return {
    free,
    slots: {
      command: slots('command', node.allowCommand),
      native: slots('native', node.allowNative),
      delivery: slots('delivery', node.allowDelivery),
    },
  }
}

export const leaseTotals = `count(*)::int AS active,
 (count(*) FILTER (WHERE executor_kind='native' AND payload_json ? 'deliveryDigest'))::int AS deliveries`

// Serialize the first registration and claims even before a node row exists.
// Configuration updates and claims acquire the node before the tenant lane.
export async function lockNode(db: TeamDbTransactionClient, id: string) {
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('devflow:node:' || $1::text,0))`, [id])
}

export async function nodeAllowance(
  db: TeamDbTransactionClient,
  worker: string | undefined,
  filter: ExecutionJobFilter,
  claim: boolean,
) {
  const legacy = { classes: null, limit: 32 }
  if (worker === undefined) return legacy
  if (claim) await lockNode(db, worker)
  const [node] = await db.query<WorkerNode & { touch: boolean }>(
    `SELECT ${nodeColumns},
 (last_seen_at IS NULL OR last_seen_at < statement_timestamp()-interval '10 seconds') AS touch
 FROM execution_worker_nodes WHERE worker_id=$1${claim ? ' FOR UPDATE' : ''}`,
    [worker],
  )
  if (!node) return legacy
  if (node.touch)
    await db.query(
      `UPDATE execution_worker_nodes SET last_seen_at=clock_timestamp()
  WHERE worker_id=$1 AND (last_seen_at IS NULL OR last_seen_at < statement_timestamp()-interval '10 seconds')`,
      [worker],
    )
  if (node.draining || (filter.sandboxMode && filter.sandboxMode !== 'docker')) return { classes: [], limit: 0 }
  // A separate statement after acquiring the node lock must see all previously
  // committed leases. Expired work remains charged until the reconciler fences it.
  const [usage] = await db.query<{ active: number; deliveries: number }>(
    `SELECT ${leaseTotals} FROM execution_jobs
   WHERE status='leased' AND lease_owner=$1`,
    [worker],
  )
  const { slots } = availableCapacity(node, usage!.active, usage!.deliveries)
  const classes = (Object.keys(slots) as WorkloadClass[]).filter(
    (c) => slots[c] > 0 && (!filter.executorKind || filter.executorKind === (c === 'delivery' ? 'native' : c)),
  )
  return { classes, limit: Math.max(0, ...classes.map((c) => slots[c])) }
}
