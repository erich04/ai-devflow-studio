import { readFile, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { withTenantTransaction } from './tenant-context'
import { splitSqlStatements } from './migrate'
import { lockReservationBudget } from '../repositories/model-call-budget'

describe('transaction-local tenant setting', () => {
  it('rejects invalid IDs before checkout and rolls a failed operation back on its own connection', async () => {
    const connection = { query: vi.fn(async (_sql: string, _params?: unknown[]) => []), release: vi.fn() }
    const provider = { checkout: vi.fn(async () => connection) }
    const callback = vi.fn(async () => { throw new Error('abort') })
    for (const id of ['', '   ', 'route:account', 'a/b', 'a\n']) {
      expect(() => withTenantTransaction(provider, id, callback)).toThrow('Invalid tenant')
    }
    expect(provider.checkout).not.toHaveBeenCalled()
    await expect(withTenantTransaction(provider, 'org-1', callback)).rejects.toThrow('abort')
    expect(connection.query.mock.calls).toEqual([['BEGIN'], ["SELECT set_config('app.tenant_id', $1, true)", ['org-1']], ['ROLLBACK']])
    expect(connection.release).toHaveBeenCalledTimes(1)
  })
  it('preserves the error raised by the callback after a query rejects', async () => {
    const databaseError = new Error('query failed')
    const wrapped = new Error('quota unavailable', { cause: databaseError })
    const connection = {
      query: vi.fn(async (sql: string) => {
        if (sql === 'SELECT failing_read()') throw databaseError
        return []
      }),
      release: vi.fn(),
    }
    const result = withTenantTransaction({ checkout: async () => connection }, 'org-1', tx =>
      tx.query('SELECT failing_read()').catch(error => {
        expect(error).toBe(databaseError)
        throw wrapped
      }))
    await expect(result).rejects.toBe(wrapped)
    expect(connection.query.mock.calls.at(-1)).toEqual(['ROLLBACK'])
    expect(connection.release).toHaveBeenCalledOnce()
  })

  it('can roll back to a savepoint and continue after a handled statement failure', async () => {
    const connection = {
      query: vi.fn(async (sql: string) => {
        if (sql === 'SELECT 1/0') throw new Error('division by zero')
        return []
      }),
      release: vi.fn(),
    }
    await withTenantTransaction({ checkout: async () => connection }, 'org-1', async tx => {
      await tx.query('SAVEPOINT probe')
      await expect(tx.query('SELECT 1/0')).rejects.toThrow('division by zero')
      await tx.query('ROLLBACK TO SAVEPOINT probe')
      await tx.query('SELECT 1')
    })
    expect(connection.query.mock.calls.map(([sql]) => sql).slice(2)).toEqual([
      'SAVEPOINT probe', 'SELECT 1/0', 'ROLLBACK TO SAVEPOINT probe', 'SELECT 1', 'COMMIT',
    ])
    expect(connection.release).toHaveBeenCalledOnce()
  })

  it('locks the stored org, the project and the shared task root in order', async () => {
    const query = vi.fn(async (sql: string, _params?: unknown[]) => sql.includes('FROM org_quotas') ? [{
      orgId: 'org', monthlyBudgetMicroUsd: '100', maxConcurrentRuns: 2, warnThresholdPct: 80, updatedAt: new Date(), updatedBy: null,
    }] : [])
    await lockReservationBudget({ query: async <T>(sql: string, params?: unknown[]) => await query(sql, params) as T[] }, 'org', {
      id: 'call', projectId: 'project', providerId: 'deepseek', billingProvider: 'deepseek', model: 'deepseek-flash', inputTokens: 1,
      maxOutputTokens: 1, createdAt: new Date().toISOString(),
      task: { rootId: 'root', taskId: 'child', maxTokens: 100, maxCostUsd: 1, rootMaxTokens: 100, rootMaxCostUsd: 1 },
    })
    expect(query.mock.calls.filter(([sql]) => sql.includes('FOR UPDATE')).map(([, params]) => params)).toEqual([
      ['org'], ['org','project'], ['org','project','project','project'], ['org','project','task','root'],
    ])
  })
})

it.each([['LF', '\n'], ['CRLF', '\r\n']])('forces fail-closed policies on every tenant relation discovered in migrations 0001 through 0033 (%s)', async (_, eol) => {
  const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations')
  const sqlFiles = (await readdir(dir)).filter(name => /^00\d\d_.*\.sql$/.test(name) && Number(name.slice(0, 4)) <= 33)
  const tables = new Set<string>()
  for (const file of sqlFiles) {
    const sql = await readFile(join(dir, file), 'utf8')
    for (const m of sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(\w+)\s*\(/gi)) tables.add(m[1]!)
  }
  // The catalog version, global login identities and aggregate organization count have no tenant payload.
  for (const global of ['schema_meta', 'auth_accounts', 'tenant_registry_count']) tables.delete(global)
  const migration = (await readFile(join(dir, '0033_multi_tenant_rls_quotas_audit.sql'), 'utf8')).replace(/\r?\n/g, eol)
  const policies = splitSqlStatements(migration).filter(s => s.startsWith('CREATE POLICY'))
  for (const table of tables) {
    expect(migration).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`)
    expect(migration).toContain(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`)
    const target = new RegExp(` ON ${table}\\s`, 'u')
    const statement = policies.find(s => target.test(s))
    expect(statement, table).toContain("NULLIF(current_setting('app.tenant_id', true), '')")
    expect(statement, table).toContain('WITH CHECK')
  }
  expect(migration.match(/CREATE TABLE security_audit_events \([\s\S]*?\n\);/)?.[0]).not.toMatch(/ON DELETE CASCADE/i)
  expect(migration).toMatch(/BEFORE UPDATE OR DELETE ON security_audit_events FOR EACH ROW EXECUTE FUNCTION reject_security_audit_mutation/)
  expect(migration).toMatch(/FUNCTION reject_security_audit_mutation\(\)[\s\S]*?RAISE EXCEPTION/)
  expect(migration).toMatch(/CREATE TABLE org_quotas[\s\S]+monthly_budget_micro_usd bigint[\s\S]+max_concurrent_runs integer/)
})
