// @vitest-environment node
import { readFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { digestExecutionJson, ExecutionJobError, executionEventTypes, executionExecutorKinds, executionJobStatuses, sandboxProviderKinds,
  type EnqueueExecutionJobInput, type ExecutionJob } from '@ai-devflow/shared'
import { splitSqlStatements } from '../db/migrate'
import { SeedExecutionJobRepository } from './seed-execution-job-repository'
import { PostgresExecutionJobRepository } from './postgres-execution-job-repository'
import type { TeamDbRepositoryClient } from '../db/client'

const input: EnqueueExecutionJobInput = { orgId: 'org', projectId: 'p', idempotencyKey: 'key', executorKind: 'command', sandboxMode: 'docker', payload: { first: true } }
const summary = { message: 'finished' }
const resultDigest = await digestExecutionJson(summary)
const complete = (job: ExecutionJob) => ({ jobId: job.id, workerId: job.leaseOwner!, leaseEpoch: job.leaseEpoch,
  inputDigest: job.inputDigest, resultDigest, resultSummary: summary })
function fixture() {
  let t = Date.parse('2026-01-01T00:00:00Z')
  const now = () => new Date(t)
  return { repo: new SeedExecutionJobRepository({ now, projectExists: (org, project) => project === 'p' || org === 'allowed' }),
    now, advance: (ms: number) => { t += ms } }
}

describe('seed execution queue', () => {
  it('atomically enqueues once per tenant and detects all incompatible replays', async () => {
    const { repo } = fixture()
    const pair = await Promise.all([repo.enqueueExecutionJob(input), repo.enqueueExecutionJob(input)])
    expect(pair.map(p => p.created).sort()).toEqual([false,true])
    const job = pair[0]!.job
    expect(pair[1]!.job.id).toBe(job.id)
    for (const patch of [{ inputDigest: 'a'.repeat(64) }, { payload: { changed: true } }, { maxAttempts: 4 }, { executorKind: 'native' }, { sandboxMode: 'e2b' }] as const) {
      await expect(repo.enqueueExecutionJob({ ...input, ...patch })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
    }
    expect((await repo.enqueueExecutionJob({ ...input, orgId: 'org2' })).created).toBe(true)
    expect(await repo.listExecutionJobEvents(job.id,'org2')).toEqual([])
    expect(await repo.getExecutionJob(job.id,'org2')).toBeNull()
    expect((await repo.listExecutionJobEvents(job.id)).map(e => e.eventType)).toEqual(['enqueued'])
    await expect(repo.enqueueExecutionJob({ ...input, projectId: 'other' })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })
  it('filters before claiming, preserves FIFO and grants each job to one concurrent caller', async () => {
    const { repo } = fixture()
    const { job } = await repo.enqueueExecutionJob(input)
    for (const f of [{ orgId: 'other' }, { projectId: 'other' }, { executorKind: 'native' }, { sandboxMode: 'microvm' }, { allowedOrgIds: [] }] as const) {
      expect(await repo.claimNextExecutionJob('unused',100,f)).toBeNull()
    }
    const claims = await Promise.all(['A','B','C'].map(worker => repo.claimNextExecutionJob(worker,100)))
    expect(claims.filter(Boolean)).toHaveLength(1)
    expect(claims[0]).toMatchObject({ id: job.id, leaseEpoch: 1, attemptCount: 1 })
  })
  it('renews live leases, fences expired and zombie writes, and retains the winning receipt', async () => {
    const { repo, now, advance } = fixture()
    await repo.enqueueExecutionJob(input)
    const first = (await repo.claimNextExecutionJob('A', 100))!
    advance(50)
    const extended = await repo.heartbeatExecutionJob(first.id, 'A', 1, 100)
    expect(Date.parse(extended.leaseExpiresAt!)).toBe(now().getTime() + 100)
    await expect(repo.heartbeatExecutionJob(first.id,'B',1,100)).rejects.toMatchObject({ code:'FENCED' })
    advance(100)
    await expect(repo.completeExecutionJob(complete(first))).rejects.toMatchObject({code:'FENCED'})
    await expect(repo.heartbeatExecutionJob(first.id,'A',1,100)).rejects.toMatchObject({ code:'FENCED' })
    expect(await repo.reconcileExpiredLeases(now(), ['other'])).toMatchObject({processedCount:0})
    expect(await repo.reconcileExpiredLeases(now())).toEqual({ processedCount:1, requeuedJobIds:[first.id], timedOutJobIds:[] })
    const second = (await repo.claimNextExecutionJob('B', 1000))!
    expect(second).toMatchObject({leaseEpoch:2,attemptCount:2})
    for (const action of [() => repo.heartbeatExecutionJob(first.id,'A',1,1000), () => repo.completeExecutionJob(complete(first)),
      () => repo.failExecutionJob({...complete(first), errorCode:'OLD', errorMessage:'late'}),
      () => repo.failExecutionJob({...complete(second), inputDigest:'1'.repeat(64), errorCode:'BAD', errorMessage:'digest'}),
      () => repo.completeExecutionJob({...complete(second), inputDigest:'1'.repeat(64)})]) {
      await expect(action()).rejects.toMatchObject({code:'FENCED'})
      expect(await repo.getExecutionJob(first.id)).toEqual(second)
    }
    const finished = await repo.completeExecutionJob(complete(second))
    expect(finished).toMatchObject({ status:'completed', resultSummary:summary, resultDigest, leaseOwner:null, leaseExpiresAt:null })
    await expect(repo.completeExecutionJob(complete(second))).rejects.toMatchObject({code:'FENCED'})
    expect(await repo.getExecutionJob(first.id)).toEqual(finished)
    expect((await repo.listExecutionJobEvents(first.id)).filter(e=>e.eventType==='fenced_rejection')).toHaveLength(9)
  })
  it('retries a failure only with attempts remaining and times out the last expired lease', async () => {
    const {repo, now, advance} = fixture()
    for (const expiry of [true,false]) {
      await repo.enqueueExecutionJob({...input,idempotencyKey:String(expiry),maxAttempts:2})
      const first = (await repo.claimNextExecutionJob('A',10))!
      const fail = { ...complete(first), retryable:true, errorCode:'TRANSIENT', errorMessage:'retry' }
      expect(await repo.failExecutionJob(fail)).toMatchObject({status:'queued',leaseEpoch:1,leaseOwner:null})
      const second = (await repo.claimNextExecutionJob('A',10))!
      if (expiry) {
        advance(10)
        expect(await repo.reconcileExpiredLeases(now())).toMatchObject({timedOutJobIds:[second.id]})
        expect(await repo.getExecutionJob(second.id)).toMatchObject({status:'failed_timeout',failureCode:'LEASE_EXPIRED'})
      } else expect(await repo.failExecutionJob({...fail,...complete(second)})).toMatchObject({status:'failed'})
      expect((await repo.listExecutionJobEvents(second.id)).map(e=>e.eventType)).toEqual(
        ['enqueued','claimed','requeued_failure','claimed',expiry?'failed_timeout':'failed'])
    }
    await expect(repo.heartbeatExecutionJob('missing','A',1,10)).rejects.toMatchObject({code:'NOT_FOUND'})
  })
})

// Script database results at the checkout boundary, and independently inspect the
// SQL, parameters, transaction order and audit writes actually issued by the repository.
function database(responses: unknown[][]) {
  const calls: { sql:string; params:unknown[] }[] = []
  const query = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const normalized = sql.replace(/\s+/g,' ').trim()
    calls.push({sql: normalized,params})
    if (['BEGIN','COMMIT','ROLLBACK',"SELECT set_config('app.tenant_id', $1, true)"].includes(normalized)) return []
    const rows = responses.shift()
    if (!rows) throw new Error('Unexpected query')
    return rows as T[]
  }
  const release = vi.fn()
  const db: TeamDbRepositoryClient = { query, close:async()=>{}, checkout:async()=>({query,release}) }
  return {repo:new PostgresExecutionJobRepository(db),calls,release}
}
const row = { ...input,id:'id',workRequestId:null,status:'leased',inputDigest:await digestExecutionJson(input.payload),
  maxAttempts:3, leaseOwner:'W',leaseEpoch:1,attemptCount:1,leaseExpiresAt:new Date(),createdAt:new Date(),updatedAt:new Date(),
  resultDigest:null,resultSummary:null,failureCode:null,failureMessage:null }

describe('repository fence input validation', () => {
  it.each(['heartbeat', 'complete', 'fail'] as const)('rejects malformed %s inputs before SQL or audit writes', async operation => {
    const { repo: seed } = fixture()
    await seed.enqueueExecutionJob(input)
    const job = (await seed.claimNextExecutionJob('worker', 1000))!
    const events = await seed.listExecutionJobEvents(job.id)
    const postgres = database([])
    const invalidFields: [string, unknown][] = [
      ['jobId', 'bad/id'], ['workerId', 'bad worker'], ['leaseEpoch', 0], ['leaseEpoch', 1.5],
      ['leaseEpoch', NaN], ['leaseEpoch', 2 ** 31],
    ]
    if (operation !== 'heartbeat') invalidFields.push(['inputDigest', 'oops'], ['inputDigest', undefined])
    for (const repo of [seed, postgres.repo]) {
      for (const [field, value] of invalidFields) {
        const receipt = { ...complete(job), errorCode: 'EXIT', errorMessage: 'failed' }
        Reflect.set(receipt, field, value)
        const rejection = operation === 'heartbeat'
          ? repo.heartbeatExecutionJob(receipt.jobId, receipt.workerId, receipt.leaseEpoch, 1000)
          : operation === 'complete' ? repo.completeExecutionJob(receipt) : repo.failExecutionJob(receipt)
        await expect(rejection).rejects.toBeInstanceOf(ExecutionJobError)
        await expect(rejection).rejects.toMatchObject({ code: 'INVALID_INPUT' })
      }
    }
    expect(postgres.calls).toEqual([])
    expect(await seed.getExecutionJob(job.id)).toEqual(job)
    expect(await seed.listExecutionJobEvents(job.id)).toEqual(events)
  })
})

describe('Postgres execution SQL',()=>{
  it('uses unique-index arbitration and compares the committed conflicting row',async()=>{
    const created=database([[{}],[row],[],[],[{retry:0}],[]])
    expect((await created.repo.enqueueExecutionJob(input)).created).toBe(true)
    expect(created.calls[1]).toEqual({ sql: "SELECT set_config('app.tenant_id', $1, true)", params: [input.orgId] })
    expect(created.calls[2]?.sql).toContain('SELECT 1 FROM projects')
    expect(created.calls[3]?.sql).toContain('ON CONFLICT (org_id, idempotency_key) DO NOTHING')
    expect(created.calls.at(-2)?.params[2]).toBe('enqueued')
    const replay=database([[{}],[],[row]])
    expect((await replay.repo.enqueueExecutionJob(input)).created).toBe(false)
    const conflict=database([[{}],[],[row]])
    await expect(conflict.repo.enqueueExecutionJob({...input,payload:{new:true}})).rejects.toMatchObject({code:'IDEMPOTENCY_CONFLICT'})
    expect(conflict.calls.at(-1)?.sql).toBe('ROLLBACK')
    const badOrg=database([])
    await expect(badOrg.repo.enqueueExecutionJob({...input,orgId:'route:bad'})).rejects.toMatchObject({code:'FORBIDDEN'})
    expect(badOrg.calls).toEqual([])
  })
  it('locks only eligible queued rows on a checked-out connection and increments epoch and attempts',async()=>{
    const db=database([[],[],[{org_id:'o',max_active:8}],[{id:'id'}],[],[row],[]])
    await db.repo.claimNextExecutionJob('W',20,{orgId:'o',allowedOrgIds:['o']})
    expect(db.calls[1]?.sql).toContain('pg_advisory_xact_lock')
    expect(db.calls[1]?.params).toEqual(['W'])
    expect(db.calls[2]?.sql).toContain('execution_worker_nodes WHERE worker_id=$1 FOR UPDATE')
    expect(db.calls[3]?.sql).toContain('FOR UPDATE OF q SKIP LOCKED')
    expect(db.calls[4]?.sql).toMatch(/status = 'queued'.*ORDER BY created_at ASC, id ASC FOR UPDATE SKIP LOCKED LIMIT 1/)
    expect(db.calls[3]?.params).toEqual(['o',null,null,null,['o'],null,false,null,null])
    expect(db.calls[6]?.sql).toMatch(/lease_epoch = lease_epoch \+ 1, attempt_count = attempt_count \+ 1/)
    expect(db.calls[6]?.params).toEqual(['id','W',20])
    expect(db.calls[7]?.params[2]).toBe('claimed')
    expect(db.calls.at(-1)?.sql).toBe('COMMIT')
    expect(db.release).toHaveBeenCalledOnce()
    expect(await database([[],[],[]]).repo.claimNextExecutionJob('W',20)).toBeNull()
  })
  it.each(['heartbeat','complete','fail'] as const)('commits audit evidence for a rejected %s CAS',async action=>{
    const db=database([[row],[],[]])
    const args={jobId:'id',workerId:'late',leaseEpoch:2,inputDigest:row.inputDigest,resultDigest,resultSummary:summary}
    const promise=action==='heartbeat'?db.repo.heartbeatExecutionJob('id','late',2,100):
      action==='complete'?db.repo.completeExecutionJob(args):db.repo.failExecutionJob({...args,errorCode:'CODE',errorMessage:'failed'})
    await expect(promise).rejects.toMatchObject({code:'FENCED'})
    const update=db.calls[2]!
    expect(update.sql).toMatch(/WHERE id=\$1 AND status='leased' AND lease_owner=\$2 AND lease_epoch=\$3 AND lease_expires_at > COALESCE\(\$4::timestamptz, clock_timestamp\(\)\)/)
    if(action!=='heartbeat') expect(update.sql).toContain('AND input_digest=$5')
    expect(update.params.slice(0,5)).toEqual(['id','late',2,null,action==='heartbeat'?100:row.inputDigest])
    expect(db.calls[3]?.params.slice(0,5)).toEqual(['id','org','fenced_rejection',1,'late'])
    expect(db.calls.at(-1)?.sql).toBe('COMMIT')
  })
  it('locks expired leases and writes both outcomes and events in one transaction',async()=>{
    const db=database([[row,{...row,id:'last',attemptCount:3}],[],[],[],[]])
    const now=new Date()
    expect(await db.repo.reconcileExpiredLeases(now,['org'])).toEqual({requeuedJobIds:['id'],timedOutJobIds:['last'],processedCount:2})
    expect(db.calls[1]?.sql).toMatch(/status='leased' AND lease_expires_at <= LEAST.*statement_timestamp.*org_id=ANY.*FOR UPDATE SKIP LOCKED LIMIT 128/)
    expect(db.calls[1]?.params).toEqual([now,['org']])
    expect(db.calls[2]?.sql).not.toContain('lease_epoch=')
    expect(db.calls[2]?.params[1]).toBe('queued')
    expect(db.calls[4]?.params).toContain('LEASE_EXPIRED')
    expect(db.calls[5]?.params[2]).toBe('failed_timeout')
  })
  it('preserves the migration splitter contract and enforces relational and immutable audit constraints',async()=>{
    const sql=await readFile(new URL('../db/migrations/0034_execution_jobs_and_leases.sql',import.meta.url),'utf8')
    const statements=splitSqlStatements(sql)
    expect(statements.find(s=>s.includes('CREATE FUNCTION'))).toContain("RAISE EXCEPTION 'execution job events are append-only'; END; $$")
    const reviews=await readFile(new URL('../db/migrations/0037_delivery_lesson_reviews.sql',import.meta.url),'utf8')
    for(const term of executionEventTypes) expect(reviews).toContain("'" + term + "'")
    for(const term of [...executionJobStatuses,...sandboxProviderKinds,...executionExecutorKinds]) expect(sql).toContain("'" + term + "'")
    for(const text of ['CREATE TABLE execution_jobs','UNIQUE (org_id, idempotency_key)','REFERENCES projects(id, organization_id)',
      'REFERENCES work_requests(id, organization_id, project_id)','CHECK (lease_epoch = attempt_count',
      'CREATE TABLE execution_job_events','BEFORE UPDATE OR DELETE OR TRUNCATE','ON execution_jobs (status, lease_expires_at)',
      'ON execution_job_events (job_id, created_at, id)']) expect(sql).toContain(text)
  })
})

describe('execution job listing', () => {
  it('applies tenant, status and authorized projects before ordered pagination', async () => {
    const { repo, advance } = fixture()
    for (const [orgId, projectId, idempotencyKey] of [['allowed','p','first'], ['allowed','private','second'],
      ['org','p','other'], ['allowed','p','last']] as const) {
      await repo.enqueueExecutionJob({ ...input, orgId, projectId, idempotencyKey })
      advance(1)
    }
    const leased = await repo.claimNextExecutionJob('w', 1000, {orgId: 'allowed', projectId: 'p'})
    const jobs = await repo.listExecutionJobs({ orgId: 'allowed', allowedProjectIds: ['p'], offset: 1, limit: 1 })
    expect(jobs.map(j => j.id)).toEqual([leased!.id])
    expect(await repo.listExecutionJobs({ orgId: 'allowed', projectId: 'p', status: 'queued' })).toMatchObject([{ idempotencyKey: 'last' }])
    expect(await repo.listExecutionJobs({ orgId: 'allowed', allowedProjectIds: [] })).toEqual([])
  })
  it('sets the tenant and parameterizes every filter and page bound on the same transaction', async () => {
    const { repo, calls } = database([[{}],[row]])
    expect(await repo.listExecutionJobs({orgId:'org',projectId:'p',status:'leased',limit:7,offset:4})).toMatchObject([{id:'id'}])
    expect(calls.map(c => c.sql)).toEqual(['BEGIN', "SELECT set_config('app.tenant_id', $1, true)",
      'SELECT 1 FROM projects WHERE organization_id=$1 AND id=$2',
      expect.stringContaining('ORDER BY created_at DESC, id DESC LIMIT $5 OFFSET $6'), 'COMMIT'])
    expect(calls[1]?.params).toEqual(['org'])
    expect(calls[3]?.params).toEqual(['org','p','leased',null,7,4])
    for (const filter of [{offset:-1}, {limit:0}, {offset:1.5}, {limit:201}, {offset:1000001}, {orgId:'route:other'}])
      await expect(repo.listExecutionJobs({orgId:'org', ...filter})).rejects.toMatchObject({code:'INVALID_INPUT'})
    expect(calls).toHaveLength(5)
    await expect(database([[]]).repo.listExecutionJobs({orgId:'org',projectId:'foreign'})).rejects.toMatchObject({code:'FORBIDDEN'})
  })
})
