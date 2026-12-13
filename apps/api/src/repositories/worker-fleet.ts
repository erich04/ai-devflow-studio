import { executionIdentifier, executionInteger, executionRecord, isTenantIdentifier } from '@ai-devflow/shared'
import type { TeamDbRepositoryClient } from '../db/client'
import { withTeamDbTransaction } from '../db/transaction'
import {
  availableCapacity,
  leaseTotals,
  nodeColumns,
  jobClass,
  lockNode,
  type WorkerNode,
  type WorkloadClass,
} from './execution-node'

type FleetPolicy = { nodes: WorkerNode[]; organizations: { orgId: string; managedWorkersOnly: boolean }[] }
type ObservedNode = WorkerNode & { active: number; deliveries: number; online: boolean }
type Counts = Record<WorkloadClass, number>

function exact(value: unknown, keys: string[]) {
  const obj = executionRecord(value)
  if (Object.keys(obj).length !== keys.length || keys.some((k) => !Object.hasOwn(obj, k)))
    throw Error('Check fleet policy keys')
  return obj
}
function flag(input: unknown) {
  if (typeof input !== 'boolean') throw Error('Expected a boolean flag')
  return input
}

export function parseFleetPolicy(input: unknown): FleetPolicy {
  const data = exact(input, ['nodes', 'organizations'])
  if (
    !Array.isArray(data.nodes) ||
    !Array.isArray(data.organizations) ||
    data.nodes.length + data.organizations.length < 1 ||
    data.nodes.length + data.organizations.length > 1000
  )
    throw Error('Supply between 1 and 1000 distinct updates')
  const nodes = data.nodes.map((raw) => {
    const n = exact(raw, [
      'workerId',
      'cpuMillis',
      'memoryMiB',
      'scratchMiB',
      'maxLeases',
      'allowCommand',
      'allowNative',
      'allowDelivery',
      'draining',
    ])
    return {
      workerId: executionIdentifier(n.workerId, 'workerId'),
      cpuMillis: executionInteger(n.cpuMillis, 'cpuMillis', 1000000),
      memoryMiB: executionInteger(n.memoryMiB, 'memoryMiB', 1048576),
      scratchMiB: executionInteger(n.scratchMiB, 'scratchMiB', 1048576),
      maxLeases: executionInteger(n.maxLeases, 'maxLeases', 64),
      allowCommand: flag(n.allowCommand),
      allowNative: flag(n.allowNative),
      allowDelivery: flag(n.allowDelivery),
      draining: flag(n.draining),
    }
  })
  const organizations = data.organizations.map((raw) => {
    const org = exact(raw, ['orgId', 'managedWorkersOnly'])
    if (!isTenantIdentifier(org.orgId)) throw Error('Invalid organization')
    return { orgId: org.orgId, managedWorkersOnly: flag(org.managedWorkersOnly) }
  })
  if (
    new Set(nodes.map((n) => n.workerId)).size !== nodes.length ||
    new Set(organizations.map((o) => o.orgId)).size !== organizations.length
  )
    throw Error('Do not repeat node or organization identifiers')
  return { nodes, organizations }
}

// Operator-only. No worker endpoint can edit the catalog or enable itself.
// Missing entries are left intact. A draining node keeps its existing leases.
export async function applyFleetPolicy(client: TeamDbRepositoryClient, input: unknown) {
  const { nodes, organizations } = parseFleetPolicy(input)
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  await withTeamDbTransaction(client, async (db) => {
    for (const n of nodes.sort((a, b) => order(a.workerId, b.workerId))) {
      await lockNode(db, n.workerId)
      await db.query(
        `INSERT INTO execution_worker_nodes
        (worker_id,cpu_millis,memory_mib,scratch_mib,max_leases,allow_command,allow_native,allow_delivery,draining)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT(worker_id) DO UPDATE SET cpu_millis=$2,memory_mib=$3,scratch_mib=$4,max_leases=$5,
          allow_command=$6,allow_native=$7,allow_delivery=$8,draining=$9,updated_at=clock_timestamp()`,
        [
          n.workerId,
          n.cpuMillis,
          n.memoryMiB,
          n.scratchMiB,
          n.maxLeases,
          n.allowCommand,
          n.allowNative,
          n.allowDelivery,
          n.draining,
        ],
      )
    }
    for (const o of organizations.sort((a, b) => order(a.orgId, b.orgId))) {
      await db.query(
        `INSERT INTO execution_queue_limits(org_id,managed_workers_only) VALUES ($1,$2)
        ON CONFLICT(org_id) DO UPDATE SET managed_workers_only=$2`,
        [o.orgId, o.managedWorkersOnly],
      )
    }
  })
}

// This is a placement estimate for one wave, not an autoscaler. Use only
// registered Docker nodes and assume their grantees cover the sampled tenants.
// Actual claims always intersect signed scopes, node envelopes and tenant limits.
export function planCapacity(ready: Counts, nodes: ObservedNode[]) {
  const unplaced = { ...ready }
  const active = nodes.filter((n) => n.online && !n.draining).map((n) => ({ ...n }))
  const versatility = (n: WorkerNode) => Number(n.allowCommand) + Number(n.allowNative) + Number(n.allowDelivery)
  active.sort((a, b) => versatility(a) - versatility(b))
  for (const type of ['delivery', 'native', 'command'] as const) {
    for (const node of active) {
      if (!unplaced[type]) break
      const allocation = Math.min(unplaced[type], availableCapacity(node, node.active, node.deliveries).slots[type])
      unplaced[type] -= allocation
      node.active += allocation
      if (type === 'delivery') node.deliveries += allocation
    }
  }
  return {
    unplaced,
    template: { cpuMillis: 4000, memoryMiB: 2048, scratchMiB: 512, maxLeases: 4 },
    suggestedAdditionalNodes: Math.ceil((unplaced.command + unplaced.native + 2 * unplaced.delivery) / 4),
  }
}

export async function inspectFleet(client: TeamDbRepositoryClient) {
  return withTeamDbTransaction(
    client,
    async (db) => {
      const nodes = await db.query<ObservedNode & { lastSeenAt: Date | null }>(`SELECT ${nodeColumns},
   last_seen_at AS "lastSeenAt",COALESCE(last_seen_at>transaction_timestamp()-interval '60 seconds',false) AS online,
   occupancy.active,occupancy.deliveries
   FROM execution_worker_nodes n CROSS JOIN LATERAL (SELECT ${leaseTotals} FROM execution_jobs
    WHERE status='leased' AND lease_owner=n.worker_id) occupancy ORDER BY worker_id`)
      const rows = await db.query<{
        kind: WorkloadClass
        queued: number
        ready: number
        oldestMs: number
      }>(`WITH ranked AS (
     SELECT org_id,${jobClass} AS kind,created_at,row_number() OVER (PARTITION BY org_id ORDER BY created_at,id) AS position
     FROM execution_jobs WHERE status='queued' AND sandbox_mode='docker' AND executor_kind IN ('command','native')
   ), running AS (SELECT org_id,count(*) AS active FROM execution_jobs WHERE status='leased' GROUP BY org_id)
   SELECT kind,count(*)::int AS queued,
    count(*) FILTER (WHERE position<=q.max_active-COALESCE(r.active,0))::int AS ready,
    GREATEST(0,EXTRACT(EPOCH FROM transaction_timestamp()-min(created_at))*1000)::float8 AS "oldestMs"
   FROM ranked JOIN execution_queue_limits q USING(org_id) LEFT JOIN running r USING(org_id)
   WHERE q.managed_workers_only GROUP BY kind ORDER BY kind`)
      const demand = { command: 0, native: 0, delivery: 0 }
      for (const r of rows) demand[r.kind] = r.ready
      const [total] = await db.query<{ queued: number; active: number; expired: number }>(`SELECT
    count(*) FILTER (WHERE status='queued')::int AS queued,
    count(*) FILTER (WHERE status='leased')::int AS active,
    count(*) FILTER (WHERE status='leased' AND lease_expires_at<=transaction_timestamp())::int AS expired
    FROM execution_jobs WHERE status IN ('queued','leased')`)
      return {
        allJobs: total,
        managedDockerQueue: rows,
        planningScope:
          'One FIFO wave for managed Docker tenants. Assumes matching grants and catalogs. No provisioning.',
        ...planCapacity(demand, nodes),
        nodes: nodes.map((n) => ({ ...n, ...availableCapacity(n, n.active, n.deliveries) })),
      }
    },
    { isolationLevel: 'repeatable_read' },
  )
}
