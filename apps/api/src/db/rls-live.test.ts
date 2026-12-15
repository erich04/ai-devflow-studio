// @vitest-environment node
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'
import { describe, expect, it } from 'vitest'
import { digestExecutionJson } from '@ai-devflow/shared'
import { readTeamMigrationCatalog, runTeamMigrations } from './migrate'
import { tenantDatabase, withTenantTransaction } from './tenant-context'
import { createPostgresPoolClient } from './postgres-client'
import { withTeamDbTransaction } from './transaction'
import type { TeamDbRepositoryClient } from './client'
import { PostgresExecutionJobRepository } from '../repositories/postgres-execution-job-repository'
import { createPostgresTeamRepository } from '../repositories/postgres-team-repository'
import { PostgresGitHubDeliveryStore } from '../routes/github-webhook-routes'
import { seedDemoTeamData } from './seed-demo'
import { authorizeProjectAction } from '../auth/authorize-project-action'

const url = process.env.TEST_DATABASE_URL
describe.skipIf(!url)('tenant RLS on PostgreSQL', () => {
  it('drains nested reads on one bound connection and recovers only from a real savepoint', async () => {
    const pool = createPostgresPoolClient({ connectionString: url!, applicationName: 'tenant-transaction-test', statementTimeoutMs: 5000 })
    const db = tenantDatabase(pool, 'org-transaction')
    try {
      await withTeamDbTransaction(db, async tx => {
        const values = await Promise.all(Array.from({ length: 8 }, (_, i) =>
          tx.query<{ tenant: string; index: number; pid: number }>("SELECT current_setting('app.tenant_id') AS tenant, $1::int AS index, pg_backend_pid() AS pid", [i])))
        expect(new Set(values.map(rows => rows[0]!.pid)).size).toBe(1)
        values.forEach((rows, i) => expect(rows[0]).toMatchObject({ tenant: 'org-transaction', index: i }))
        await tx.query('SAVEPOINT probe')
        await expect(tx.query('SELECT 1/0')).rejects.toMatchObject({ code: '22012' })
        await tx.query('ROLLBACK TO SAVEPOINT probe')
        expect(await tx.query('SELECT 17 AS value')).toEqual([{ value: 17 }])
      })
      await expect(withTeamDbTransaction(db, async tx => {
        await tx.query('SELECT 1/0').catch(() => undefined)
      })).rejects.toMatchObject({ code: '22012' })
      expect(await pool.query("SELECT NULLIF(current_setting('app.tenant_id', true), '') AS tenant")).toEqual([{ tenant: null }])
    } finally { await pool.close() }
  })

  it('isolates rows and transactions, preserves audit history and admits concurrent calls under one org lock', async () => {
    const schema = 'tenant_test_' + randomUUID().replaceAll('-', '')
    const admin = new Pool({ connectionString: url })
    const [identity] = (await admin.query<{ elevated: boolean }>(
      'SELECT rolsuper OR rolbypassrls AS elevated FROM pg_roles WHERE rolname=current_user')).rows
    const role = identity?.elevated ? schema + '_app' : null
    let pool: Pool | undefined
    try {
      if (role) {
        await admin.query(`CREATE ROLE ${role} NOSUPERUSER NOBYPASSRLS`)
        await admin.query(`GRANT ${role} TO CURRENT_USER`)
      }
      await admin.query(`CREATE SCHEMA ${schema} AUTHORIZATION ${role ?? 'CURRENT_USER'}`)
      pool = new Pool({ connectionString: url, options: `-c search_path=${schema},pg_catalog${role ? ' -c role=' + role : ''}` })
      const pg = pool
      const db: TeamDbRepositoryClient = {
        query: async (sql, params) => (await pg.query(sql, params)).rows,
        checkout: async () => {
          const connection = await pg.connect()
          return { query: async (sql, params) => (await connection.query(sql, params)).rows, release: discard => connection.release(discard) }
        },
        close: async () => {},
      }
      const catalog = await readTeamMigrationCatalog()
      const migration = '0033_multi_tenant_rls_quotas_audit'
      const migrations = catalog.some(m => m.version === 33) ? catalog : [...catalog, {
        version: 33, name: migration, sql: await readFile(join(dirname(fileURLToPath(import.meta.url)), 'migrations', migration + '.sql'), 'utf8'),
      }]
      await runTeamMigrations(db, migrations.filter(m => m.version < 33))
      await db.query("INSERT INTO organizations(id,name,slug) VALUES ('legacy-org','Existing team','legacy-org')")
      expect((await runTeamMigrations(db, migrations)).appliedVersions).toEqual([33, 34, 35, 36, 37, 38, 39, 40, 41])
      expect((await runTeamMigrations(db, migrations)).appliedVersions).toEqual([])
      const repo = createPostgresTeamRepository(db, { multiOrganizationEnabled: true })
      expect(await repo.security.getQuota('legacy-org')).toMatchObject({ orgId: 'legacy-org', maxConcurrentRuns: 32 })
      const alice = await repo.resolveOrBootstrapGitHubIdentity({ providerAccountId: '4101', name: 'Alice' })
      const bob = await repo.resolveOrBootstrapGitHubIdentity({ providerAccountId: '4102', name: 'Bob' })
      if (alice.status !== 'created' || bob.status !== 'created') throw new Error('Expected two fresh organizations')
      const session = await repo.resolveBrowserSession(alice.identity.authAccount.id)
      const other = await repo.resolveBrowserSession(bob.identity.authAccount.id, bob.identity.user.organizationId)
      if (!session || !other) throw new Error('Missing browser sessions')
      const input = { name: 'Test', description: '', repository: 'test/repo', slug: 'test' }
      const a = await repo.createProject(input, session)
      const b = await repo.createProject(input, other)
      expect(await db.query('SELECT id FROM projects')).toEqual([])
      await expect(db.query("INSERT INTO organizations (id,name,slug) VALUES ('unscoped','X','unscoped')")).rejects.toMatchObject({ code: '42501' })
      await withTenantTransaction(db, session.organizationId, async tx => {
        expect(await tx.query('SELECT id FROM projects')).toEqual([{ id: a.id }])
        expect(await tx.query('UPDATE projects SET name=$1 WHERE id=$2 RETURNING id', ['changed', b.id])).toEqual([])
      })
      await expect(withTenantTransaction(db, session.organizationId, tx =>
        tx.query('UPDATE projects SET organization_id=$1 WHERE id=$2', [other.organizationId, a.id]))).rejects.toMatchObject({ code: '42501' })
      expect(await db.query('SELECT id FROM projects')).toEqual([])
      const principal = { session, authentication: { kind: 'session_cookie' as const, tokenRecordId: null } }
      await expect(authorizeProjectAction(repo.security, principal, b.id, 'write')).rejects.toMatchObject({ code: 'CROSS_TENANT_ACCESS_DENIED' })
      const audit = await repo.security.listSecurityEvents(session.organizationId, { eventType: 'cross_tenant_attempt', offset: 0, limit: 5 })
      expect(audit).toEqual([expect.objectContaining({ metadata: { actorOrgId: session.organizationId, targetOrgId: other.organizationId } })])
      for (const statement of ["UPDATE security_audit_events SET reason='changed' WHERE id=$1", 'DELETE FROM security_audit_events WHERE id=$1']) {
        await expect(withTenantTransaction(db, session.organizationId, tx => tx.query(statement, [audit[0]!.id]))).rejects.toMatchObject({ code: '55000' })
      }
      const owner = await repo.resolveBrowserSession(alice.identity.authAccount.id, session.organizationId)
      if (!owner) throw new Error('Missing owner')
      const code = await repo.createDesktopPairingCode({ projectId: a.id }, owner)
      const paired = await repo.exchangeDesktopPairingCode({ code: code.code })
      expect((await repo.resolveDesktopTokenSession(paired.token))?.tokenRecordId).toBe(paired.tokenId)
      await repo.security.updateQuota(session.organizationId, session.userId, { monthlyBudgetMicroUsd: 1000000, maxConcurrentRuns: 1, warnThresholdPct: 80 })
      await repo.saveRuntimeBudgetPolicy({ projectId: a.id, enabled: true, monthlyLimitUsd: 100,
        currency: 'USD', warningThresholdUsd: 80, updatedAt: new Date().toISOString() }, session)
      // A secondary organization identity must be selected by its current membership.
      const organizations = repo.organizations!
      const invitation = await organizations.invite(owner.authAccountId, owner.organizationId, { providerAccountId: '4102',
        role: 'member', status: 'active', projects: [{ projectId: a.id, role: 'member' }] })
      await organizations.accept(other.authAccountId, invitation.token)
      const joined = await repo.resolveBrowserSession(other.authAccountId, owner.organizationId)
      if (!joined) throw new Error('Missing invited membership')
      expect((await organizations.list(other.authAccountId)).map(o => o.id).sort()).toEqual([owner.organizationId, other.organizationId].sort())
      const oldMember = { session: joined, authentication: { kind: 'session_cookie' as const, tokenRecordId: null } }
      await expect(authorizeProjectAction(repo, oldMember, a.id, 'write')).resolves.toMatchObject({ role: 'member' })
      const memberPair = await repo.createDesktopPairingCode({ projectId: a.id }, joined)
      const memberToken = await repo.exchangeDesktopPairingCode({ code: memberPair.code })
      await organizations.updateMember(owner.authAccountId, owner.organizationId, joined.userId, { status: 'disabled', role: 'member', projects: [] })
      await expect(authorizeProjectAction(repo, oldMember, a.id, 'write')).rejects.toMatchObject({ status: 403 })
      expect(await repo.resolveDesktopTokenSession(memberToken.token)).toBeNull()
      expect(await repo.security.listSecurityEvents(owner.organizationId, { eventType: 'org_membership_changed', limit: 5, offset: 0 })).toEqual(
        expect.arrayContaining([expect.objectContaining({ action: 'member.updated' }), expect.objectContaining({ action: 'invitation.accepted' })]))
      const quote = { projectId: a.id, billingProvider: 'deepseek' as const, providerId: 'deepseek', model: 'deepseek-flash',
        inputTokens: 100, maxOutputTokens: 100, createdAt: new Date().toISOString() }
      const results = await Promise.all(['first','second'].map(id => repo.reserveModelCall({ ...quote, id }, session)))
      expect(results.map(r => r.accepted).sort(), JSON.stringify(results)).toEqual([false, true])
      const acceptedId = results[0]!.accepted ? 'first' : 'second'
      await repo.settleModelCall({ id: acceptedId, projectId: a.id, state: 'not_sent' }, session)
      expect((await repo.reserveModelCall({ ...quote, id: 'third' }, session)).accepted).toBe(true)
      await withTenantTransaction(db, session.organizationId, tx => tx.query('DELETE FROM org_quotas WHERE organization_id=$1', [session.organizationId]))
      expect(await repo.reserveModelCall({ ...quote, id: 'missing-quota' }, session)).toMatchObject({
        accepted: false, orgQuota: { reason: 'quota_unavailable' },
      })
      expect(await repo.security.listSecurityEvents(session.organizationId, { eventType: 'quota_blocked', limit: 4, offset: 0 }))
        .toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'quota_unavailable' }), expect.objectContaining({ reason: 'concurrency' })]))
      const jobRepo = new PostgresExecutionJobRepository(db)
      const enqueued = await jobRepo.enqueueExecutionJob({
        orgId: session.organizationId, projectId: a.id, idempotencyKey: 'rls-job-1',
        executorKind: 'native', sandboxMode: 'docker', payload: { task: 'verify-rls' },
      })
      expect(enqueued).toMatchObject({ created: true, job: { orgId: session.organizationId, projectId: a.id, status: 'queued' } })
      await expect(jobRepo.enqueueExecutionJob({
        orgId: session.organizationId, projectId: b.id, idempotencyKey: 'rls-job-cross-org',
        executorKind: 'native', sandboxMode: 'docker', payload: { task: 'cross-org' },
      })).rejects.toMatchObject({ code: 'FORBIDDEN' })
      const claimed = await jobRepo.claimNextExecutionJob('worker-rls-1', 30_000, {
        orgId: session.organizationId, allowedOrgIds: [session.organizationId],
      })
      expect(claimed).toMatchObject({ id: enqueued.job.id, status: 'leased', leaseEpoch: 1 })
      const completed = await jobRepo.completeExecutionJob({
        jobId: claimed!.id, workerId: 'worker-rls-1', leaseEpoch: claimed!.leaseEpoch,
        inputDigest: claimed!.inputDigest, resultDigest: await digestExecutionJson({ ok: true }), resultSummary: { ok: true },
      })
      expect(completed).toMatchObject({ id: enqueued.job.id, status: 'completed' })
      const forced = await db.query<{ relname: string }>(
        `SELECT c.relname
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relkind = 'r' AND c.relrowsecurity AND c.relforcerowsecurity`,
        [schema],
      )
      expect(forced.map(({ relname }) => relname)).toEqual(
        expect.arrayContaining(['github_webhook_deliveries', 'run_collaboration_entries']),
      )
      const payloadSha256 = 'a'.repeat(64)
      await expect(db.query(
        `INSERT INTO github_webhook_deliveries (delivery_id, organization_id, project_id, event_type, installation_id, repository, payload_sha256)
         VALUES ('unscoped-delivery', $1, $2, 'issues', '42', 'team/repo', $3)`,
        [session.organizationId, a.id, payloadSha256],
      )).rejects.toMatchObject({ code: '42501' })
      const deliveryStore = new PostgresGitHubDeliveryStore(db)
      const webhookDelivery = {
        orgId: session.organizationId,
        projectId: a.id,
        actorId: session.userId,
        repository: 'team/repo',
        installationId: '42',
        deliveryId: 'rls-webhook-delivery-1',
        eventType: 'issues',
        payloadSha256,
        workRequest: {
          projectId: a.id,
          title: 'Webhook RLS issue',
          request: 'Verify webhook delivery tenant isolation.',
          expiresAt: null,
          idempotencyKey: 'github-rls-webhook-delivery-1',
          source: 'github_webhook' as const,
        },
      }
      expect(await deliveryStore.accept(webhookDelivery)).toMatchObject({ outcome: 'created', workRequestId: expect.any(String) })
      expect(await deliveryStore.accept(webhookDelivery)).toEqual({ outcome: 'duplicate' })
      expect(await deliveryStore.accept({
        ...webhookDelivery,
        orgId: other.organizationId,
        projectId: b.id,
        actorId: other.userId,
        workRequest: { ...webhookDelivery.workRequest, projectId: b.id },
      })).toEqual({ outcome: 'denied' })
      expect(await db.query('SELECT delivery_id FROM github_webhook_deliveries')).toEqual([])
      await withTenantTransaction(db, session.organizationId, async tx => {
        expect(await tx.query('SELECT delivery_id FROM github_webhook_deliveries')).toEqual([{ delivery_id: 'rls-webhook-delivery-1' }])
      })
      await withTenantTransaction(db, other.organizationId, async tx => {
        expect(await tx.query('SELECT delivery_id FROM github_webhook_deliveries')).toEqual([])
      })
      await expect(withTenantTransaction(db, other.organizationId, tx => tx.query(
        `INSERT INTO github_webhook_deliveries (delivery_id, organization_id, project_id, event_type, installation_id, repository, payload_sha256)
         VALUES ('cross-org-delivery', $1, $2, 'issues', '42', 'team/repo', $3)`,
        [session.organizationId, a.id, payloadSha256],
      ))).rejects.toMatchObject({ code: '42501' })
      expect(await repo.security.listSecurityEvents(session.organizationId, { eventType: 'github_webhook_received', offset: 0, limit: 5 })).toEqual([
        expect.objectContaining({ eventType: 'github_webhook_received', projectId: a.id, traceId: 'rls-webhook-delivery-1' }),
      ])
      // Use two different clients against the same row, with FORCE RLS and
      // no bypass privileges. These are coordination rights, not run execution.
      const team = tenantDatabase(db,'org-demo')
      await seedDemoTeamData(team)
      const participant = async (name:string) => {
        const session=await repo.resolveBrowserSession('acct-demo-'+name,'org-demo')
        if(!session) throw new Error('Missing participant')
        return {organizationId:'org-demo',projectId:'p-payments',runId:'run-health-001',userId:name,role:session.role,session}
      }
      const members = await Promise.all(['u-yu','u-wang'].map(participant))
      const inputClaim = {operation:'claim' as const, expectedVersion:0,runVersion:1,commandId:'first'}
      const claims = await Promise.allSettled(members.map(member=>repo.collaborate(member,inputClaim)))
      expect(claims.filter(c=>c.status==='fulfilled')).toHaveLength(1)
      expect(claims.find(c=>c.status==='rejected')).toMatchObject({reason:{status:409}})
      const winner=members[claims.findIndex(c=>c.status==='fulfilled')]!
      const receiver=members.find(member=>member!==winner)!
      const viewer={...winner,desktopTokenId:'collab-test-desktop'}
      await expect(repo.collaborate(viewer)).rejects.toMatchObject({status:403})
      await team.query(`INSERT INTO desktop_tokens
        (id,organization_id,project_id,user_id,token_hash,issued_role,expires_at)
        VALUES ($1,$2,$3,$4,'fixture','member',now()+interval '1 hour')`,[viewer.desktopTokenId,winner.organizationId,winner.projectId,winner.userId])
      expect((await repo.collaborate(viewer)).view).toMatchObject({canTakeover:false,recipients:expect.arrayContaining([{id:receiver.userId,name:expect.any(String)}])})
      await team.query('UPDATE desktop_tokens SET revoked_at=now() WHERE id=$1',[viewer.desktopTokenId])
      await expect(repo.collaborate(viewer)).rejects.toMatchObject({status:403})
      const restarted=createPostgresTeamRepository(db,{multiOrganizationEnabled:true})
      expect((await restarted.collaborate(winner,inputClaim)).appended).toBe(false)
      const handoff={operation:'handoff' as const,text:'Review regression tests',expectedVersion:1,runVersion:1,commandId:'assign',targetId:receiver.userId}
      await expect(restarted.collaborate(winner,{...handoff,targetId:other.userId})).rejects.toMatchObject({status:403})
      await restarted.collaborate(winner,handoff)
      expect((await repo.collaborate(receiver)).view).toMatchObject({ownerId:receiver.userId,version:2})
      expect(await db.query('SELECT * FROM run_collaboration_entries')).toEqual([])
      expect(await withTenantTransaction(db,session.organizationId,tx=>tx.query('SELECT * FROM run_collaboration_entries'))).toEqual([])
      await team.query('UPDATE workflow_runs SET run_version=2 WHERE id=$1',[winner.runId])
      const release={operation:'release' as const,commandId:'release',runVersion:1,expectedVersion:2}
      await expect(repo.collaborate(receiver,release)).rejects.toMatchObject({status:409})
      await team.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[receiver.projectId,receiver.userId])
      await expect(repo.collaborate(receiver,{...release,runVersion:2})).rejects.toMatchObject({status:403})
      await expect(repo.collaborate(receiver)).rejects.toMatchObject({status:403})
      expect((await repo.collaborate(winner)).view.version).toBe(2)
    } finally {
      await pool?.end()
      try {
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
        if (role) await admin.query(`DROP ROLE IF EXISTS ${role}`)
      } finally { await admin.end() }
    }
  }, 90_000)
})
