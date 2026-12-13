// @vitest-environment node
import { digestExecutionJson } from '@ai-devflow/shared'
import { withTenantTransaction } from './tenant-context'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresPoolClient } from './postgres-client'
import { readTeamMigrationCatalog, runTeamMigrations } from './migrate'
import { createPostgresTeamRepository } from '../repositories/postgres-team-repository'
import { PostgresExecutionJobRepository } from '../repositories/postgres-execution-job-repository'
import { applyGatewayPolicy, readGatewayHealth, removeGatewayPolicy } from '../repositories/model-gateway'
import { applyFleetPolicy, inspectFleet } from '../repositories/worker-fleet'
import { createWorkerBudgetAdapter, resolveWorkerJobRoute } from '../routes/worker-job-routes'

const url = process.env.TEST_DATABASE_URL
describe.skipIf(!url)('distributed execution on PostgreSQL', () => {
  const schema = 'queue_test_' + randomUUID().replaceAll('-', '')
  const connect = (connectionString: string) => createPostgresPoolClient({
    connectionString, applicationName: 'queue-tests', statementTimeoutMs: 10000,
  })
  let db: ReturnType<typeof connect>, second: typeof db, admin: typeof db
  beforeAll(async () => {
    admin = connect(url!)
    await admin.query('CREATE SCHEMA ' + schema)
    const scoped = new URL(url!)
    scoped.searchParams.set('options', '-c search_path=' + schema + ',pg_catalog')
    db = connect(scoped.href)
    second = connect(scoped.href)
    await runTeamMigrations(db, await readTeamMigrationCatalog())
  }, 30000)
  afterAll(async () => {
    await Promise.all([db?.close(), second?.close()])
    try { await admin?.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE') }
    finally { await admin?.close() }
  })

  async function tenant(id: string, pool = db) {
    const team = createPostgresTeamRepository(pool, { multiOrganizationEnabled: true })
    const identity = await team.resolveOrBootstrapGitHubIdentity({ providerAccountId: id, name: 'Queue member ' + id })
    if (identity.status !== 'created') throw new Error('Expected a new team')
    const session = await team.resolveBrowserSession(identity.identity.authAccount.id)
    if (!session) throw new Error('Expected a session')
    const project = await team.createProject({ name: 'Queue', repository: 'test/queue', slug: 'queue', description: '' }, session)
    const orgId = session.organizationId
    const submit = (pool: typeof db, idempotencyKey: string, task = 'demo') => resolveWorkerJobRoute(
      'POST', '/api/worker/jobs', new PostgresExecutionJobRepository(pool), {
        principal: { session, authentication: { kind: 'session_cookie', tokenRecordId: null } },
        onAudit: () => {},
        body: { orgId, projectId: project.id, idempotencyKey, executorKind: 'native', sandboxMode: 'docker', payload: { task } },
      })
    return { orgId, submit, session, projectId: project.id }
  }

  async function meteredTenant(n: string) {
    const org = await tenant(n)
    const { orgId, projectId, session } = org
    const ledger = createPostgresTeamRepository(second, { multiOrganizationEnabled: true })
    await ledger.saveRuntimeBudgetPolicy(
      {
        projectId,
        enabled: true,
        monthlyLimitUsd: 1000,
        warningThresholdUsd: 800,
        currency: 'USD',
        updatedAt: new Date().toISOString(),
      },
      session,
    )
    const workerId = 'meter-' + n
    const queue = new PostgresExecutionJobRepository(db)
    const peer = new PostgresExecutionJobRepository(second)
    const budget = createWorkerBudgetAdapter(ledger)
    async function next(key: string, governed = false) {
      expect(
        await resolveWorkerJobRoute('POST', '/api/worker/jobs', queue, {
          budget,
          principal: { session, authentication: { kind: 'session_cookie', tokenRecordId: null } },
          body: {
            orgId,
            projectId,
            idempotencyKey: key,
            executorKind: 'native',
            sandboxMode: 'docker',
            payload: { prompt: 'meter' },
          },
        }),
      ).toMatchObject({ status: 201 })
      const modelCapability = { providerId: 'deepseek', model: 'deepseek-flash' } as const
      if (governed) {
        expect(await peer.claimableExecutionJobs({ orgId })).toBe(0)
        expect(
          await peer.claimNextExecutionJob(workerId, 30000, {
            orgId,
            modelCapability: { ...modelCapability, model: 'deepseek-pro' },
          }),
        ).toBeNull()
        expect(await queue.claimableExecutionJobs({ orgId, modelCapability })).toBe(1)
      }
      const job = (await queue.claimNextExecutionJob(workerId, 30000, { orgId, modelCapability }))!
      const { id: jobId, leaseEpoch, inputDigest } = job
      const fence = { jobId, leaseEpoch, workerId, inputDigest }
      const quote = {
        id: key,
        projectId,
        model: 'deepseek-flash',
        providerId: 'deepseek',
        inputTokens: 9300,
        maxOutputTokens: 100,
        billingProvider: 'deepseek',
        boundBasis: 'deepseek-request-bytes-v1',
      }
      const call = (verb: string, body: object, adapter = budget) =>
        resolveWorkerJobRoute('POST', '/api/worker/jobs/' + jobId + '/budget/' + verb, peer, {
          principal: { kind: 'worker', workerId, orgIds: [orgId], permissions: ['heartbeat'] },
          budget: adapter,
          body: { ...body, leaseEpoch },
        })
      const expire = () =>
        db.query("UPDATE execution_jobs SET lease_expires_at=now()-interval '1s' WHERE id=$1", [jobId])
      return { job, call, quote, expire, fence }
    }
    return { orgId, projectId, queue, peer, next, budget, session }
  }

  it('does not re-dispatch possible paid work on expiry, stop or a lost acknowledgement', async () => {
    const { orgId, queue, peer, next } = await meteredTenant('88001')
    const pending = await next('lost')
    expect(await pending.call('reserve', { quote: pending.quote })).toMatchObject({
      status: 200,
      body: { accepted: true },
    })
    await pending.expire()
    expect(await peer.reconcileExpiredLeases(new Date(), [orgId])).toEqual({
      processedCount: 1,
      timedOutJobIds: [pending.job.id],
      requeuedJobIds: [],
    })
    expect(await queue.getExecutionJob(pending.job.id)).toMatchObject({
      status: 'failed_timeout',
      failureCode: 'MODEL_REVIEW_REQUIRED',
    })
    expect(await queue.claimNextExecutionJob('replacement', 30000, { orgId })).toBeNull()
    const stopped = await next('stop')
    expect(await stopped.call('reserve', { quote: stopped.quote })).toMatchObject({ status: 200 })
    expect(
      await stopped.call('settle', {
        settlement: { id: 'stop', state: 'completed', usage: { inputTokens: 20, outputTokens: 5 } },
      }),
    ).toMatchObject({ status: 200 })
    expect(
      await queue.failExecutionJob({
        ...stopped.fence,
        retryable: true,
        errorCode: 'WORKER_STOPPED',
        errorMessage: 'stopped',
      }),
    ).toMatchObject({ status: 'failed', failureCode: 'MODEL_REVIEW_REQUIRED' })
    const safe = await next('never-sent')
    expect(await safe.call('reserve', { quote: safe.quote })).toMatchObject({ status: 200 })
    expect(await safe.call('settle', { settlement: { id: 'never-sent', state: 'not_sent' } })).toMatchObject({
      status: 200,
    })
    await safe.expire()
    expect(await peer.reconcileExpiredLeases(new Date(), [orgId])).toMatchObject({ requeuedJobIds: [safe.job.id] })
    expect(await queue.claimNextExecutionJob('replacement', 30000, { orgId })).toMatchObject({
      id: safe.job.id,
      leaseEpoch: 2,
    })
  })

  it('checks the lease and active membership again inside the charging transaction after authorization', async () => {
    for (const revoke of [true, false]) {
      const { orgId, next, budget, session } = await meteredTenant(revoke ? '88002' : '88003')
      const { quote, expire, call } = await next('race')
      const res = await call(
        'reserve',
        { quote },
        {
          ...budget,
          async reserveModelCall(...args) {
            if (revoke)
              await withTenantTransaction(db, orgId, (tx) =>
                tx.query(
                  "UPDATE organization_memberships SET status='disabled' WHERE organization_id=$1 AND user_id=$2",
                  [orgId, session.userId],
                ),
              )
            else await expire()
            return budget.reserveModelCall(...args)
          },
        },
      )
      expect(res).toMatchObject({ status: revoke ? 403 : 409 })
      expect(
        await withTenantTransaction(db, orgId, (tx) =>
          tx.query('SELECT id FROM model_call_attempts WHERE organization_id=$1', [orgId]),
        ),
      ).toEqual([])
    }
  })

  async function gatewayTenant(n: string, fallbackModel: string | null = 'deepseek-v4-pro') {
    const org = await meteredTenant(n)
    const { orgId } = org
    const policy = {
      orgId,
      providerId: 'deepseek',
      primaryModel: 'deepseek-flash',
      fallbackModel,
      failureThreshold: 1,
      cooldownMs: 30000,
      timeoutMs: 2000,
      notSentRetries: 2,
    }
    await applyGatewayPolicy(db, policy)
    const first = await org.next('route', true)
    const alternate = createWorkerBudgetAdapter(createPostgresTeamRepository(db, { multiOrganizationEnabled: true }))
    const reserve = (id: string, api = org.budget) =>
      first.call('reserve', { gatewayVersion: 1, quote: { ...first.quote, id } }, api)
    const settle = (id: string, outcome: 'ok' | 'unavailable' | 'timeout' | 'ignored') =>
      first.call('settle', {
        gatewayOutcome: outcome,
        settlement: {
          id,
          state: outcome === 'ok' ? 'completed' : 'failed',
          usage: { inputTokens: 20, outputTokens: 3 },
        },
      })
    const cool = () =>
      db.query("UPDATE execution_model_circuits SET open_until=now()-interval '1s' WHERE org_id=$1 AND model=$2", [
        orgId,
        policy.primaryModel,
      ])
    return { ...org, policy, first, alternate, reserve, settle, cool }
  }

  it('shares a circuit across replicas, budgets the approved alternate and allows one probe after cooldown', async () => {
    const { first, orgId, alternate, reserve, settle, cool, policy } = await gatewayTenant('88110')
    expect(await first.call('reserve', { quote: first.quote })).toMatchObject({ status: 409 })
    const primary = {
      status: 200,
      body: { route: { model: policy.primaryModel, choice: 'primary', timeoutMs: 2000, probe: false } },
    }
    expect(await reserve('a')).toMatchObject(primary)
    expect(await reserve('late')).toMatchObject(primary)
    expect(await settle('a', 'unavailable')).toMatchObject({ status: 200 })
    expect(await settle('a', 'unavailable')).toMatchObject({ status: 200 })
    expect(await settle('late', 'ok')).toMatchObject({ status: 200 })
    const fallback = await reserve('b', alternate)
    expect(fallback).toMatchObject({
      status: 200,
      body: { route: { model: policy.fallbackModel, choice: 'fallback', probe: false } },
    })
    const priced = await withTenantTransaction(db, orgId, (tx) =>
      tx.query<{ model: string; tokens: number; cost: number }>(
        `
      SELECT json->>'model' AS model,(json->>'inputTokens')::int AS tokens,(json->>'projectedCostUsd')::float8 AS cost
      FROM model_call_attempts WHERE organization_id=$1 ORDER BY created_at`,
        [orgId],
      ),
    )
    expect(priced).toHaveLength(3)
    expect(priced.at(-1)).toMatchObject({
      model: policy.fallbackModel,
      tokens: 9300 + policy.fallbackModel!.length - policy.primaryModel.length,
    })
    expect(priced.at(-1)!.cost).toBeGreaterThan(priced[0]!.cost)
    expect(await settle('b', 'ok')).toMatchObject({ status: 200 })
    await cool()
    const attempts = await Promise.all([reserve('c'), reserve('d', alternate)])
    const probe = attempts.findIndex((row) => (row?.body as {route?:{probe:boolean}}|undefined)?.route?.probe === true)
    expect(attempts[probe]).toMatchObject({ status: 200, body: { route: { choice: 'primary', probe: true } } })
    expect(attempts[1 - probe]).toMatchObject({ status: 200, body: { route: { choice: 'fallback', probe: false } } })
    expect(await settle(probe === 0 ? 'c' : 'd', 'ok')).toMatchObject({ status: 200 })
    expect(await reserve('after')).toMatchObject(primary)
    expect(await readGatewayHealth(second, orgId)).toMatchObject({
      dispatches: 6,
      circuits: expect.arrayContaining([
        expect.objectContaining({ model: policy.primaryModel, state: 'closed', failures: 0 }),
      ]),
    })
  })
  it('rejects all-open routes without reserving money, reclaims an orphan probe and ignores a delayed result', async () => {
    const { orgId, reserve, settle, cool, policy } = await gatewayTenant('88111', null)
    expect(await reserve('a')).toMatchObject({ status: 200 })
    expect(await settle('a', 'timeout')).toMatchObject({ status: 200 })
    expect(await reserve('b')).toMatchObject({ status: 503, body: { gatewayBlock: 'circuit_open', accepted: false } })
    expect(await readGatewayHealth(db, orgId)).toMatchObject({ dispatches: 1 })
    await cool()
    expect(await reserve('lost')).toMatchObject({ body: { route: { probe: true } } })
    await db.query("UPDATE execution_model_circuits SET probe_until=now()-interval '1s' WHERE org_id=$1", [orgId])
    expect(await reserve('second')).toMatchObject({ body: { route: { probe: true } } })
    expect(await settle('lost', 'ok')).toMatchObject({ status: 200 })
    expect(await reserve('third')).toMatchObject({ status: 503 })
    expect(await settle('second', 'unavailable')).toMatchObject({ status: 200 })
    await applyGatewayPolicy(db, policy)
    expect(await reserve('fourth')).toMatchObject({ status: 503 })
  })

  it('does not consume a probe on budget refusal, affect a neighboring tenant or accept a stale removal', async () => {
    const t = await gatewayTenant('88112')
    const other = await gatewayTenant('88113')
    const { orgId, session, projectId, reserve, settle, cool, policy } = t
    expect(await reserve('original')).toMatchObject({ status: 200 })
    expect(await settle('original', 'unavailable')).toMatchObject({ status: 200 })
    expect(await other.reserve('same')).toMatchObject({ body: { route: { choice: 'primary', probe: false } } })
    const ledger = createPostgresTeamRepository(db, { multiOrganizationEnabled: true })
    const setLimit = (monthlyLimitUsd: number) =>
      ledger.saveRuntimeBudgetPolicy(
        {
          projectId,
          enabled: true,
          monthlyLimitUsd,
          warningThresholdUsd: monthlyLimitUsd / 2,
          currency: 'USD',
          updatedAt: new Date().toISOString(),
        },
        session,
      )
    await setLimit(0.0002)
    expect(await reserve('too-much')).toMatchObject({ status: 402 })
    await cool()
    expect(await reserve('too-much-probe')).toMatchObject({ status: 402 })
    const health = await readGatewayHealth(db, orgId)
    expect(health).toMatchObject({
      dispatches: 1,
      circuits: expect.arrayContaining([expect.objectContaining({ state: 'probe_ready' })]),
    })
    await setLimit(100)
    expect(await reserve('pending')).toMatchObject({ body: { route: { probe: true } } })
    await applyGatewayPolicy(second, { ...policy, timeoutMs: 5000 })
    await expect(removeGatewayPolicy(db, orgId, health.revision!)).rejects.toThrow('revision')
    expect(await settle('pending', 'unavailable')).toMatchObject({ status: 200 })
    expect(await reserve('healthy')).toMatchObject({
      body: { route: { probe: false, timeoutMs: 5000, choice: 'primary' } },
    })
    const reset = await readGatewayHealth(db, orgId)
    await removeGatewayPolicy(db, orgId, reset.revision!)
    expect(await readGatewayHealth(db, orgId)).toMatchObject({ policy: null, circuits: [] })
  })

  it('upgrades v35 with a live lease and queued job, preserving replays and append-only events', async () => {
    // Separate from the empty-install schema so both paths run on every integration build.
    const legacy = schema + '_legacy'
    await admin.query('CREATE SCHEMA ' + legacy)
    const scoped = new URL(url!)
    scoped.searchParams.set('options', '-c search_path=' + legacy + ',pg_catalog')
    const pool = connect(scoped.href)
    try {
      const catalog = await readTeamMigrationCatalog()
      const before = await runTeamMigrations(pool, catalog.filter(migration => migration.version <= 35))
      expect(before.schemaVersion).toBe(35)
      const org = await tenant('5001', pool)
      const { orgId, projectId } = org
      const payload = { task: 'demo' }
      const inputDigest = await digestExecutionJson(payload)
      // Use the v35 storage format. The new admission code requires the v36 limits table.
      await pool.query(`INSERT INTO execution_jobs
        (id,org_id,project_id,idempotency_key,executor_kind,sandbox_mode,input_digest,payload_json,
          status,lease_epoch,attempt_count,lease_owner,lease_expires_at)
        VALUES ('running',$1,$2,'active','native','docker',$3,$4,'leased',1,1,'worker-v35',clock_timestamp()+interval '1 minute'),
          ('waiting',$1,$2,'pending','native','docker',$3,$4,'queued',0,0,NULL,NULL)`,
        [orgId, projectId, inputDigest, JSON.stringify(payload)])
      await pool.query(`INSERT INTO execution_job_events(job_id,org_id,event_type,lease_epoch,worker_id)
        VALUES ('running',$1,'enqueued',0,NULL),('running',$1,'claimed',1,'worker-v35'),('waiting',$1,'enqueued',0,NULL)`, [orgId])
      const upgraded = await runTeamMigrations(pool, catalog)
      expect(upgraded.appliedVersions).toEqual(catalog.filter(step=>step.version>35).map(step=>step.version))
      expect((await runTeamMigrations(pool, catalog)).appliedVersions).toEqual([])
      const jobs = new PostgresExecutionJobRepository(pool)
      expect(await jobs.claimableExecutionJobs({orgId})).toBe(1)
      expect(await jobs.heartbeatExecutionJob('running','worker-v35',1,30000)).toMatchObject({leaseEpoch:1, inputDigest})
      expect((await org.submit(pool, 'pending'))?.status).toBe(200)
      expect(await pool.query('SELECT tokens::int AS tokens FROM execution_queue_limits WHERE org_id=$1', [orgId])).toEqual([{ tokens:32 }])
      expect(await jobs.claimNextExecutionJob('worker-new',30000,{orgId})).toMatchObject({id:'waiting',leaseEpoch:1,inputDigest})
      expect((await jobs.listExecutionJobEvents('running',orgId)).map(row => row.eventType)).toEqual(['enqueued','claimed','heartbeat'])
      await expect(pool.query("DELETE FROM execution_job_events WHERE job_id='running'")).rejects.toThrow(/append-only/)
      expect((await org.submit(pool, 'next'))?.status).toBe(201)
      await pool.query("UPDATE execution_jobs SET lease_expires_at=now()-interval '1s' WHERE id='running'")
      expect(await jobs.reconcileExpiredLeases(new Date(),[orgId])).toMatchObject({timedOutJobIds:['running']})
      expect(await jobs.getExecutionJob('running')).toMatchObject({failureCode:'MODEL_REVIEW_REQUIRED'})
    } finally {
      await pool.close()
      await admin.query('DROP SCHEMA IF EXISTS ' + legacy + ' CASCADE')
    }
  }, 30000)

  it('admits only fitting Docker jobs on signed nodes across API replicas, drains and releases capacity', async () => {
    const a = await tenant('5071'),
      b = await tenant('5072')
    const left = new PostgresExecutionJobRepository(db),
      right = new PostgresExecutionJobRepository(second)
    const submitDelivery = async (org: typeof a) =>
      left.enqueueExecutionJob({
        orgId: org.orgId,
        projectId: org.projectId,
        idempotencyKey: 'heavy',
        executorKind: 'native',
        sandboxMode: 'docker',
        payload: { deliveryDigest: 'a'.repeat(64), prompt: 'Two containers', cpu: 1 },
      })
    const heavy = await submitDelivery(a)
    await a.submit(db, 'light')
    await b.submit(second, 'other')
    const both = { allowedOrgIds: [a.orgId, b.orgId] }
    await db.query('UPDATE execution_queue_limits SET managed_workers_only=true WHERE org_id=ANY($1::text[])', [
      both.allowedOrgIds,
    ])
    await db.query(`INSERT INTO execution_worker_nodes(worker_id,cpu_millis,memory_mib,scratch_mib,max_leases,allow_delivery)
      VALUES ('node-light',4000,512,256,4,true), ('node-full',2000,1024,192,1,true)`)
    expect(await left.claimNextExecutionJob('not-managed', 30000, both)).toBeNull()
    const principal = {
      kind: 'worker' as const,
      workerId: 'node-light',
      permissions: ['claim'] as const,
      orgIds: both.allowedOrgIds,
    }
    const demand = () =>
      resolveWorkerJobRoute('POST', '/api/worker/jobs/demand', left, {
        principal,
        body: {
          filter: { executorKind: 'native', sandboxMode: 'docker', cpuMillis: 9000, allowedClasses: ['delivery'] },
        },
      })
    expect((await demand())?.body).toMatchObject({ claimable: 1 })
    const claims = await Promise.all(
      Array.from({ length: 8 }, (_, i) => (i % 2 ? left : right).claimNextExecutionJob('node-light', 30000, both)),
    )
    const leased = claims.filter((job) => job !== null)
    expect(leased).toHaveLength(1)
    const job = leased[0]!
    expect(job.id).not.toBe(heavy.job.id)
    expect((await demand())?.body).toMatchObject({ claimable: 0 })
    await db.query('UPDATE execution_worker_nodes SET draining=true WHERE worker_id=$1', ['node-light'])
    await left.heartbeatExecutionJob(job.id, 'node-light', job.leaseEpoch, 30000)
    await right.completeExecutionJob({
      jobId: job.id,
      workerId: 'node-light',
      leaseEpoch: job.leaseEpoch,
      inputDigest: job.inputDigest,
      resultDigest: await digestExecutionJson({}),
      resultSummary: {},
    })
    expect(await right.claimNextExecutionJob('node-light', 30000, both)).toBeNull()
    expect(await right.claimNextExecutionJob('node-full', 30000, { orgId: a.orgId, excludeDelivery: true })).toBeNull()
    const other = await right.claimNextExecutionJob('node-full', 30000, { orgId: a.orgId })
    expect(other?.id).toBe(heavy.job.id)
    expect(await left.claimNextExecutionJob('node-full', 30000, both)).toBeNull()
    await db.query('UPDATE execution_worker_nodes SET draining=false WHERE worker_id=$1', ['node-light'])
    expect(await left.claimNextExecutionJob('node-light', 30000, both)).not.toBeNull()
  }, 30000)

  it('updates operator policies atomically and separates backlog from one tenant-limited wave', async () => {
    const a = await tenant('5073')
    const node = {
      workerId: 'fleet-1',
      cpuMillis: 1000,
      memoryMiB: 512,
      scratchMiB: 128,
      maxLeases: 4,
      allowCommand: true,
      allowNative: true,
      allowDelivery: false,
      draining: false,
    }
    const policy = { nodes: [node], organizations: [{ orgId: a.orgId, managedWorkersOnly: true }] }
    await expect(
      applyFleetPolicy(db, {
        nodes: [node],
        organizations: [...policy.organizations, { orgId: 'missing-tenant', managedWorkersOnly: true }],
      }),
    ).rejects.toMatchObject({ code: '23503' })
    expect((await inspectFleet(second)).nodes.find((n) => n.workerId === node.workerId)).toBeUndefined()
    await applyFleetPolicy(db, policy)
    await db.query('UPDATE execution_queue_limits SET max_active=2 WHERE org_id=$1', [a.orgId])
    for (const key of ['a', 'b', 'c']) await a.submit(db, key)
    const repo = new PostgresExecutionJobRepository(second)
    const info = await inspectFleet(db)
    expect(info.managedDockerQueue.find((row) => row.kind === 'native')).toMatchObject({ queued: 3, ready: 2 })
    expect(info.nodes.find((n) => n.workerId === node.workerId)?.online).toBe(false)
    expect(await repo.claimableExecutionJobs({ orgId: a.orgId }, node.workerId)).toBe(1)
    expect(await repo.claimNextExecutionJob(node.workerId, 30000, { orgId: a.orgId })).not.toBeNull()
    const result = await inspectFleet(db)
    expect(result.nodes.find((n) => n.workerId === node.workerId)).toMatchObject({
      online: true,
      active: 1,
      slots: { native: 0 },
    })
    expect(result.managedDockerQueue.find((row) => row.kind === 'native')).toMatchObject({ queued: 2, ready: 1 })
    expect(JSON.stringify(result)).not.toContain('idempotencyKey')
    await applyFleetPolicy(second, { nodes: [{ ...node, draining: true }], organizations: [] })
    expect(await repo.claimableExecutionJobs({ orgId: a.orgId }, node.workerId)).toBe(0)
  }, 30000)

  it('keeps the ingress trace when a replay or another API claims the job after expiry', async () => {
    const t = await tenant('5074')
    const first = new PostgresExecutionJobRepository(db),
      other = new PostgresExecutionJobRepository(second)
    const submit = (traceId: string) =>
      resolveWorkerJobRoute('POST', '/api/worker/jobs', first, {
        traceId,
        principal: { session: t.session, authentication: { kind: 'session_cookie', tokenRecordId: null } },
        body: {
          orgId: t.orgId,
          projectId: t.projectId,
          idempotencyKey: 'corr',
          executorKind: 'command',
          sandboxMode: 'docker',
          traceId: 'body-is-untrusted',
          payload: { task: 'testing' },
        },
      })
    expect(await submit('ingress-req')).toMatchObject({ status: 201, body: { job: { traceId: 'ingress-req' } } })
    expect(await submit('replay')).toMatchObject({ status: 200, body: { job: { traceId: 'ingress-req' } } })
    const job = (await other.claimNextExecutionJob('trace-a', 9000, { orgId: t.orgId }))!
    expect(job.traceId).toBe('ingress-req')
    await db.query("UPDATE execution_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [
      job.id,
    ])
    await first.reconcileExpiredLeases(new Date(), [t.orgId])
    const retry = await first.claimNextExecutionJob('trace-b', 9000, { orgId: t.orgId })
    expect(retry).toMatchObject({ traceId: 'ingress-req', id: job.id, leaseEpoch: 2 })
    expect((await other.listExecutionJobEvents(job.id, t.orgId)).map((row) => row.detail.traceId)).toEqual(
      Array(4).fill('ingress-req'),
    )
  })
  it('shares admission across replicas without billing replays, conflicts or another tenant', async () => {
    const a = await tenant('5011'), b = await tenant('5012')
    const first = await a.submit(db, 'first')
    expect(first?.status).toBe(201)
    await db.query('UPDATE execution_queue_limits SET burst=2, tokens=2, rate_per_minute=1 WHERE org_id=$1', [a.orgId])
    const burst = await Promise.all(Array.from({ length: 12 }, (_, i) => a.submit(i % 2 ? second : db, 'burst-' + i)))
    expect(burst.filter(r => r?.status === 201)).toHaveLength(2)
    const blocked = burst.filter(r => r?.status === 429)
    expect(blocked).toHaveLength(10)
    for (const response of blocked) {
      expect(response?.body).toMatchObject({ code: 'QUEUE_RATE_LIMIT', traceId: expect.any(String) })
      expect(Number(response?.headers?.['retry-after'])).toBeGreaterThan(0)
    }
    expect((await a.submit(second, 'first'))?.status).toBe(200)
    expect((await a.submit(second, 'first', 'different'))?.status).toBe(409)
    expect((await b.submit(second, 'another'))?.status).toBe(201)
    await db.query("UPDATE execution_queue_limits SET refilled_at=clock_timestamp()-interval '61 seconds' WHERE org_id=$1", [a.orgId])
    expect((await a.submit(second, 'retry'))?.status).toBe(201)
    expect(await db.query('SELECT count(*)::int AS n FROM execution_jobs WHERE org_id=$1', [a.orgId])).toEqual([{ n: 4 }])
  })

  it('bounds outstanding jobs including leases, skips saturated orgs and hands off an expired attempt', async () => {
    const a = await tenant('5021'), b = await tenant('5022')
    const one = new PostgresExecutionJobRepository(db), two = new PostgresExecutionJobRepository(second)
    for (const key of ['early', 'next', 'later']) await a.submit(db, key)
    await b.submit(db, 'other')
    await db.query('UPDATE execution_queue_limits SET max_outstanding=3, max_active=1, tokens=1, rate_per_minute=1 WHERE org_id=$1', [a.orgId])
    const allowedOrgIds = [a.orgId, b.orgId]
    const original = (await one.claimNextExecutionJob('worker-one', 30000, { allowedOrgIds }))!
    expect(original).toMatchObject({ orgId: a.orgId, idempotencyKey: 'early' })
    expect((await a.submit(second, 'overflow'))?.body).toMatchObject({ code: 'QUEUE_FULL' })
    expect((await two.claimNextExecutionJob('worker-two', 30000, { allowedOrgIds }))?.orgId).toBe(b.orgId)
    expect(await two.claimNextExecutionJob('worker-two', 30000, { allowedOrgIds })).toBeNull()
    expect((await two.reconcileExpiredLeases(new Date(Date.now() + 60000), [a.orgId])).processedCount).toBe(0)
    await db.query("UPDATE execution_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [original.id])
    const reports = await Promise.all([one, two].map(repo => repo.reconcileExpiredLeases(new Date(), [a.orgId])))
    expect(reports.flatMap(r => r.requeuedJobIds)).toEqual([original.id])
    const claims = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      (i % 2 ? one : two).claimNextExecutionJob('takeover-' + i, 30000, { allowedOrgIds })))
    const winners = claims.filter(j => j !== null)
    expect(winners).toHaveLength(1)
    const recovered = winners[0]!
    expect(recovered).toMatchObject({ id: original.id, leaseEpoch: 2 })
    await expect(one.heartbeatExecutionJob(original.id, 'worker-one', 1, 30000)).rejects.toMatchObject({ code: 'FENCED' })
    await two.failExecutionJob({ jobId: recovered.id, workerId: recovered.leaseOwner!, leaseEpoch: 2,
      inputDigest: recovered.inputDigest, errorCode: 'REJECTED', errorMessage: 'stop' })
    expect((await a.submit(db, 'overflow'))?.status).toBe(201)
    const usage = await resolveWorkerJobRoute('GET', '/api/worker/jobs/usage?projectId=' + a.projectId, one, {
      principal: { session: a.session, authentication: { kind: 'session_cookie', tokenRecordId: null } },
    })
    expect(usage?.body).toMatchObject({ members: [{ userId:a.session.userId, attempts:2, incomplete:2, cpuUsec:null }] })
  })

  it('reports only claimable demand and rotates tenants even when one has older work', async () => {
    const a = await tenant('5031'), b = await tenant('5032')
    const jobs = new PostgresExecutionJobRepository(db)
    for (const key of ['a1', 'a2', 'a3']) await a.submit(db, key)
    for (const key of ['b1', 'b2']) await b.submit(second, key)
    await db.query('UPDATE execution_queue_limits SET max_active=2 WHERE org_id=$1', [a.orgId])
    const allowedOrgIds = [a.orgId, b.orgId]
    const demand = (filter: unknown, permissions: ('claim' | 'read')[] = ['claim']) =>
      resolveWorkerJobRoute('POST', '/api/worker/jobs/demand', jobs, {
        principal: { kind: 'worker', workerId: 'pool', orgIds: allowedOrgIds, permissions }, body: { filter },
      })
    expect((await demand({}))?.body).toEqual({ claimable: 4 })
    expect((await demand({ allowedOrgIds: [a.orgId] }))?.body).toEqual({ claimable: 2 })
    expect((await demand({ executorKind: 'command' }))?.body).toEqual({ claimable: 0 })
    expect((await demand({ sandboxMode: 'local_readonly' }))?.body).toEqual({ claimable: 0 })
    expect((await demand({ orgId: 'foreign' }))?.status).toBe(403)
    expect((await demand({}, ['read']))?.status).toBe(403)
    for (const idempotencyKey of ['a1', 'b1', 'a2', 'b2']) {
      expect((await jobs.claimNextExecutionJob('pool', 30000, { allowedOrgIds }))?.idempotencyKey).toBe(idempotencyKey)
    }
    expect((await demand({}))?.body).toEqual({ claimable: 0 })
  })

  it('serializes owner corrections across replicas and derives recall from current project leases only', async () => {
    const a = await tenant('5041'), b = await tenant('5042')
    const one = new PostgresExecutionJobRepository(db), two = new PostgresExecutionJobRepository(second)
    const deliveryDigest = 'b'.repeat(64)
    async function claim({orgId,projectId,session}:typeof a, key:string) {
      await one.enqueueExecutionJob({orgId,projectId,requestedByUserId:session.userId,idempotencyKey:key,
        executorKind:'native',sandboxMode:'docker',payload:{prompt:'Fix',deliveryDigest}})
      const job = await two.claimNextExecutionJob('w',30000,{orgId,projectId})
      return {orgId,projectId,jobId:job!.id,workerId:'w',inputDigest:job!.inputDigest,leaseEpoch:1}
    }
    const first = await claim(a,'first')
    const resultSummary = {verification:{status:'passed', deliveryDigest,leaseEpoch:1,artifactDigest:'c'.repeat(64),
      cases:[{id:'one',criterionId:'first',kind:'change',passed:true}]}}
    await one.completeExecutionJob({...first,resultSummary,resultDigest:await digestExecutionJson(resultSummary)})
    const next = await claim(a,'next')
    expect((await two.deliveryHistory(next)).evidence[0]?.id).toBe(first.jobId)
    expect((await two.deliveryHistory(await claim(b,'next'))).evidence).toEqual([])
    const team = createPostgresTeamRepository(db,{multiOrganizationEnabled:true})
    const other = await team.createProject({name:'Other',repository:'test/other',slug:'other',description:''},a.session)
    expect((await one.deliveryHistory(await claim({...a,projectId:other.id},'other'))).evidence).toEqual([])
    const request = { ...first,reviewer:a.session.userId,action:'quarantine' as const,expectedRevision:0 }
    const results = await Promise.allSettled([one.reviewLesson(request),two.reviewLesson(request)])
    expect(results.map(r=>r.status).sort()).toEqual(['fulfilled','rejected'])
    expect(await one.deliveryHistory(next)).toEqual({ evidence:[],quarantined:1,invalid:0 })
    await two.reviewLesson({...request,action:'restore',expectedRevision:1})
    expect((await one.deliveryHistory(next)).evidence).toHaveLength(1)
    await db.query("UPDATE execution_jobs SET lease_expires_at=clock_timestamp() WHERE id=$1",[next.jobId])
    await expect(two.deliveryHistory(next)).rejects.toMatchObject({code:'FENCED'})
    await expect(one.deliveryHistory(first)).rejects.toMatchObject({code:'FENCED'})
  })
})
