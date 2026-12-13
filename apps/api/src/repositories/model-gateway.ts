import { randomUUID } from 'node:crypto'
import {
  DEEPSEEK_CONTEXT_TOKENS,
  ExecutionJobError,
  isTenantIdentifier,
  parseGatewayPolicy,
  type GatewayOutcome,
  type GatewayPolicy,
  type GatewayRoute,
  type ModelCallQuote,
  type ModelCallSettlement,
} from '@ai-devflow/shared'
import type { TeamDbRepositoryClient } from '../db/client'
import { withTeamDbTransaction, type TeamDbTransactionClient as Tx } from '../db/transaction'
import type { WorkerModelLease } from './team-repository'

type PolicyRow = { revision: string; policy_json: GatewayPolicy }
export type RouteBinding = { revision: string; generation: number; route: GatewayRoute }

// Route changes serialize with claims. A repeated deployment must not clear
// a running circuit. In-flight receipts retain their original revision.
export async function applyGatewayPolicy(client: TeamDbRepositoryClient, value: unknown) {
  const policy = parseGatewayPolicy(value)
  return withTeamDbTransaction(client, async (tx) => {
    await lockQueue(tx, policy.orgId)
    const changed = await tx.query(
      `INSERT INTO execution_model_routes(org_id,revision,policy_json) VALUES($1,$2,$3)
    ON CONFLICT(org_id) DO UPDATE SET policy_json=$3,revision=$2,updated_at=clock_timestamp()
    WHERE execution_model_routes.policy_json IS DISTINCT FROM $3::jsonb RETURNING revision`,
      [policy.orgId, randomUUID(), JSON.stringify(policy)],
    )
    if (!changed.length) return
    await tx.query('DELETE FROM execution_model_circuits WHERE org_id=$1', [policy.orgId])
    for (const model of [policy.primaryModel, policy.fallbackModel])
      if (model)
        await tx.query('INSERT INTO execution_model_circuits(org_id,model) VALUES($1,$2)', [policy.orgId, model])
  })
}
async function lockQueue(tx: Tx, orgId: string) {
  if (!isTenantIdentifier(orgId)) throw Error('Invalid organization')
  await tx.query('INSERT INTO execution_queue_limits(org_id) VALUES($1) ON CONFLICT DO NOTHING', [orgId])
  await tx.query('SELECT org_id FROM execution_queue_limits WHERE org_id=$1 FOR UPDATE', [orgId])
}
export async function removeGatewayPolicy(client: TeamDbRepositoryClient, orgId: string, revision: string) {
  await withTeamDbTransaction(client, async (tx) => {
    await lockQueue(tx, orgId)
    const removed = await tx.query(
      'DELETE FROM execution_model_routes WHERE org_id=$1 AND revision=$2 RETURNING org_id',
      [orgId, revision],
    )
    if (!removed.length) throw Error('Policy missing or revision changed')
  })
}
export async function readGatewayHealth(client: TeamDbRepositoryClient, orgId: string) {
  if (!isTenantIdentifier(orgId)) throw Error('Invalid organization')
  return withTeamDbTransaction(client, async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    const [config] = await tx.query<PolicyRow>(
      'SELECT revision,policy_json FROM execution_model_routes WHERE org_id=$1',
      [orgId],
    )
    const circuits = await tx.query<{ model: string; state: string; failures: number }>(
      `
     SELECT model,failures,generation,open_until,probe_until,
       CASE WHEN open_until IS NULL THEN 'closed' WHEN probe_until>statement_timestamp() THEN 'probing'
         WHEN open_until>statement_timestamp() THEN 'open' ELSE 'probe_ready' END AS state
     FROM execution_model_circuits WHERE org_id=$1 ORDER BY model`,
      [orgId],
    )
    const outcomes = await tx.query<{ count: number; model: string; state: string; outcome: GatewayOutcome | null }>(
      `
     SELECT route_json->'route'->>'model' AS model,state,outcome,count(*)::int AS count
     FROM execution_model_dispatches WHERE org_id=$1 AND route_json IS NOT NULL
       AND created_at>=statement_timestamp()-interval '24 hours' GROUP BY 1,2,3 ORDER BY 1,2,3`,
      [orgId],
    )
    return {
      orgId,
      revision: config?.revision ?? null,
      policy: config ? parseGatewayPolicy(config.policy_json) : null,
      circuits,
      windowHours: 24,
      dispatches: outcomes.reduce((sum, row) => sum + row.count, 0),
      outcomes,
    }
  })
}

async function policyFor(tx: Tx, orgId: string) {
  const [row] = await tx.query<PolicyRow>(
    'SELECT revision,policy_json FROM execution_model_routes WHERE org_id=$1 FOR SHARE',
    [orgId],
  )
  if (!row) return null
  const policy = parseGatewayPolicy(row.policy_json)
  if (policy.orgId !== orgId) throw new ExecutionJobError('INVALID_STATE')
  return { revision: row.revision, policy }
}

// Called under the org quota, project budget and job locks. A probe lease
// becomes visible only if its exact, routed quote was admitted and committed.
export async function chooseRoute(
  tx: Tx,
  orgId: string,
  lease: WorkerModelLease,
  quote: ModelCallQuote,
): Promise<RouteBinding | 'open' | null> {
  const config = await policyFor(tx, orgId)
  if (!config) return null
  const { revision, policy: p } = config
  if (
    lease.gatewayVersion !== 1 ||
    quote.providerId !== p.providerId ||
    quote.model !== p.primaryModel ||
    (p.providerId === 'deepseek'
      ? quote.billingProvider !== 'deepseek' || quote.boundBasis !== 'deepseek-request-bytes-v1'
      : quote.billingProvider !== 'openai_compatible')
  )
    throw new ExecutionJobError('INVALID_STATE')
  for (const model of [p.primaryModel, p.fallbackModel]) {
    if (!model) continue
    const [c] = await tx.query<{ generation: number; probe: boolean; blocked: boolean }>(
      `
     SELECT generation,open_until IS NOT NULL AS probe,
       COALESCE(open_until>clock_timestamp() OR probe_until>clock_timestamp(),false) AS blocked
     FROM execution_model_circuits WHERE org_id=$1 AND model=$2 FOR UPDATE`,
      [orgId, model],
    )
    if (!c) throw new ExecutionJobError('INVALID_STATE')
    if (c.blocked) continue
    return {
      revision,
      generation: c.generation,
      route: {
        providerId: p.providerId,
        model,
        choice: model === p.primaryModel ? 'primary' : 'fallback',
        probe: c.probe,
        timeoutMs: p.timeoutMs,
        notSentRetries: p.notSentRetries,
      },
    }
  }
  return 'open'
}

export function routedQuote(quote: ModelCallQuote, route: GatewayRoute): ModelCallQuote {
  if (route.choice === 'primary') return quote
  // Only the ASCII model field changes. Never subtract from an already capped quote.
  const extra = Math.max(0, route.model.length - quote.model.length)
  return { ...quote, model: route.model, inputTokens: Math.min(DEEPSEEK_CONTEXT_TOKENS, quote.inputTokens + extra) }
}

export async function holdProbe(tx: Tx, orgId: string, callId: string, binding: RouteBinding) {
  if (!binding.route.probe) return
  // Include both HTTP accounting round trips. A dead Worker cannot monopolize a probe.
  await tx.query(
    `UPDATE execution_model_circuits SET probe_id=$1,
  probe_until=clock_timestamp()+$2*interval '1 millisecond' WHERE org_id=$3 AND model=$4`,
    [callId, binding.route.timeoutMs + 30000, orgId, binding.route.model],
  )
}

export async function reportOutcome(
  tx: Tx,
  orgId: string,
  input: ModelCallSettlement,
  binding: RouteBinding,
  outcome: GatewayOutcome,
) {
  if ((input.state === 'not_sent' && outcome !== 'ignored') || (input.state !== 'completed' && outcome === 'ok'))
    throw new ExecutionJobError('INVALID_INPUT')
  const config = await policyFor(tx, orgId)
  if (!config || config.revision !== binding.revision) return
  const { model, probe } = binding.route
  const [state] = await tx.query<{ generation: number; failures: number; probe_id: string | null }>(
    `
   SELECT generation,failures,probe_id FROM execution_model_circuits WHERE org_id=$1 AND model=$2 FOR UPDATE`,
    [orgId, model],
  )
  if (!state || state.generation !== binding.generation || (probe && state.probe_id !== input.id)) return
  const key = [orgId, model]
  if (outcome === 'ignored') {
    if (probe)
      await tx.query(
        'UPDATE execution_model_circuits SET probe_id=NULL,probe_until=NULL WHERE org_id=$1 AND model=$2',
        key,
      )
    return
  }
  if (outcome === 'ok') {
    await tx.query(
      `UPDATE execution_model_circuits SET failures=0,open_until=NULL,probe_id=NULL,probe_until=NULL,generation=generation+$3
       WHERE org_id=$1 AND model=$2`,
      [...key, probe ? 1 : 0],
    )
  } else if (probe || state.failures + 1 >= config.policy.failureThreshold) {
    await tx.query(
      `UPDATE execution_model_circuits SET failures=LEAST(failures+1,1000000),
     open_until=clock_timestamp()+$3*interval '1 millisecond',probe_id=NULL,probe_until=NULL,generation=generation+1
     WHERE org_id=$1 AND model=$2`,
      [...key, config.policy.cooldownMs],
    )
  } else await tx.query('UPDATE execution_model_circuits SET failures=failures+1 WHERE org_id=$1 AND model=$2', key)
}
