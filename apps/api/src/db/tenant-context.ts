import { createHash, randomUUID } from 'node:crypto'
import { isTenantIdentifier, type SecurityAuditInput } from '@ai-devflow/shared'
import type { TeamDbConnectionProvider } from './client'
import { withTeamDbTransaction, type TeamDbTransactionClient, type TeamDbTransactionOptions } from './transaction'

export function withTenantTransaction<T>(client: TeamDbConnectionProvider, tenantId: string,
  work: (tx: TeamDbTransactionClient) => Promise<T>, options?: TeamDbTransactionOptions): Promise<T> {
  if (!isTenantIdentifier(tenantId)) throw new Error('Invalid tenant ID')
  return withTeamDbTransaction(client, async tx => {
    await setTenantContext(tx, tenantId)
    // A pg connection executes one statement at a time. Queue reads from existing
    // Promise.all callers and drain them before rollback, commit, or pool release.
    let tail: Promise<unknown> = Promise.resolve()
    const serial: TeamDbTransactionClient = {
      query<T>(sql: string, params?: unknown[]) {
        const next = tail.then(() => tx.query<T>(sql, params))
        // Each caller receives its own rejection. The drain tracks completion only.
        tail = next.catch(() => undefined)
        return next
      },
    }
    try { return await work(serial) } finally { await tail }
  }, options)
}

export async function setTenantContext(tx: TeamDbTransactionClient, tenantId: string) {
  if (!isTenantIdentifier(tenantId)) throw new Error('Invalid tenant ID')
  await tx.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId])
}

export type SecurityAuditSink = { recordSecurityEvent(event: SecurityAuditInput): Promise<void> }

export function logCrossTenantAttempt(sink: SecurityAuditSink, details: {
  actorId: string; actorKind: string; actorOrgId: string; targetOrgId: string | null
  projectId: string | null; action: string; traceId: string; reason: string
}) {
  const { actorOrgId, targetOrgId, ...event } = details
  return sink.recordSecurityEvent({ ...event, orgId: actorOrgId, eventType: 'cross_tenant_attempt', result: 'denied',
    metadata: { actorOrgId, targetOrgId } })
}

export async function insertSecurityEvent(tx: TeamDbTransactionClient, event: SecurityAuditInput) {
  await tx.query(`INSERT INTO security_audit_events (id, organization_id, event_type, actor_id, actor_kind, project_id,
    trace_id, action, result, reason, metadata_json) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,
    [randomUUID(), event.orgId, event.eventType, event.actorId, event.actorKind, event.projectId ?? null,
      event.traceId ?? randomUUID(), event.action, event.result, event.reason, JSON.stringify(event.metadata ?? {})])
}

// Repositories which already start a transaction retain their isolation level and
// checkout. Direct reads receive a short transaction on a single pool connection.
export function tenantDatabase(pool: import('./client').TeamDbRepositoryClient, orgId: string): import('./client').TeamDbRepositoryClient {
  if (!isTenantIdentifier(orgId)) throw new Error('Invalid tenant ID')
  return {
    query: (sql, params) => withTenantTransaction(pool, orgId, tx => tx.query(sql, params)),
    close: async () => {},
    async checkout() {
      const connection = await pool.checkout()
      return {
        release: () => connection.release(),
        async query<T>(sql: string, params?: unknown[]) {
          const rows = await connection.query<T>(sql, params)
          if (/^BEGIN(?:\s|$)/i.test(sql)) {
            try { await setTenantContext(connection, orgId) }
            catch (error) { await connection.query('ROLLBACK'); throw error }
          }
          return rows
        },
      }
    },
  }
}

export async function lookupTenantRoutes(tx: TeamDbTransactionClient, kind: 'account' | 'user' | 'desktop' | 'pair' | 'invite' | 'project' | 'gate' | 'work' | 'run' | 'receipt', key: string) {
  // Reserved routing contexts cannot be used as tenant IDs in the public transaction API.
  const route = kind + ':' + createHash('sha256').update(key).digest('hex')
  await tx.query("SELECT set_config('app.tenant_id', $1, true)", ['route:' + route])
  return tx.query<{ organization_id: string }>('SELECT organization_id FROM tenant_auth_routes WHERE route_key = $1 ORDER BY organization_id', [route])
}
