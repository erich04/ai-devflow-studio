// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { digestExecutionJson, isValidTraceId, parseExecutionJobRecord, type ExecutionJob } from '@ai-devflow/shared'
import type { RequestPrincipal } from '../auth/request-auth'
import { TenantAccessError } from '../auth/authorize-project-action'
import { SeedExecutionJobRepository } from '../repositories/seed-execution-job-repository'
import { createSeedTeamRepository } from '../repositories/team-repository'
import { createWorkerBudgetAdapter, resolveWorkerJobRoute, type WorkerPrincipal, type WorkerJobRouteOptions } from './worker-job-routes'
import { createTenantSecurityRepository } from '../repositories/organization-repository'
import type { TeamDbRepositoryClient } from '../db/client'

const user: RequestPrincipal = { authentication: { kind:'session_cookie',tokenRecordId:null },
  session: { source:'authenticated',authAccountId:'acct',organizationId:'org',userId:'u',role:'member',
    projectMemberships:[{projectId:'p',userId:'u',role:'member'}] } }
const worker: WorkerPrincipal = {kind:'worker',workerId:'W',orgIds:['org'],permissions:['claim','heartbeat','complete','fail','reconcile','read']}
const input = { orgId:'org',projectId:'p',idempotencyKey:'key',sandboxMode:'docker',executorKind:'native',payload:{ x:true } }
function setup() {
  const repo=new SeedExecutionJobRepository({projectExists:(org,project)=>org==='org' && project==='p'})
  const call=async(path: string,principal: RequestPrincipal | WorkerPrincipal | null,body?: unknown,method='POST')=>{
    const result=await resolveWorkerJobRoute(method,'/api/worker/jobs'+path,repo,{principal,body})
    if(!result) throw new Error('Unexpected unmatched route')
    return result
  }
  return {call,repo}
}
describe('worker job routes',()=>{
  it('accounts each attempt to the authenticated submitter and omits fenced writes and unrelated members', async () => {
    const { call } = setup()
    const owner: RequestPrincipal = { ...user, session: { ...user.session, role:'owner', userId:'owner' } }
    await call('', user, { ...input, submittedBy:'bad', payload:{ requestedByUserId:'bad' } })
    const compute = { startMode:'cold', containers:2, measured:1, cpuUsec:12, elapsedMs:40, memoryPeakBytes:100, acquireMs:10 }
    for (const epoch of [1, 2]) {
      const { job } = (await call('/claim',worker,{leaseDurationMs:30000})).body as {job: ExecutionJob}
      const path = '/' + job.id + '/fail'
      const fail = { leaseEpoch:epoch, inputDigest:job.inputDigest, errorCode:'EXIT', errorMessage:'failed', retryable:epoch===1 }
      expect((await call(path,worker,{...fail, resultSummary:{compute:{...compute, measured:3}}})).status).toBe(400)
      expect((await call(path,worker,{...fail, resultSummary:{compute}})).status).toBe(200)
      expect((await call(path,worker,{...fail, resultSummary:{compute}})).status).toBe(409)
    }
    const url = '/usage?projectId=p'
    await call('',owner,{ ...input, idempotencyKey:'second' })
    const { job } = (await call('/claim',worker,{leaseDurationMs:30000})).body as {job: ExecutionJob}
    await call('/' + job.id + '/fail', worker,{leaseEpoch:1,inputDigest:job.inputDigest,errorCode:'EXIT',errorMessage:'old worker'})
    const me = { userId:'u',attempts:2,cpuUsec:24,memoryPeakBytes:100,incomplete:2,elapsedMs:80 }
    expect((await call(url,user,{},'GET')).body).toMatchObject({ members:[me], truncated:false })
    expect((await call(url,owner,{},'GET')).body).toMatchObject({ members:[
      { userId:'owner',attempts:1,cpuUsec:null,incomplete:1 }, me] })
    expect((await call(url,worker,{},'GET')).status).toBe(403)
    expect((await call('/usage?projectId=wrong',user,{},'GET')).status).toBe(403)
    expect((await call(url + '&userId=owner',user,{},'GET')).status).toBe(400)
  })
  it('authenticates before operating and bounds enqueue and inspection by tenant and project',async()=>{
    const {call,repo}=setup()
    expect(await resolveWorkerJobRoute('GET','/other',repo)).toBeNull()
    for(const [path,method] of [['','POST'],['/claim','POST'],['/x','GET'],['/reconcile','POST']] as const)
      expect((await call(path,null,{},method)).status).toBe(401)
    expect((await call('',user,{...input,orgId:'other'})).status).toBe(403)
    expect((await call('',worker,input)).status).toBe(403)
    expect((await call('',user,{...input,projectId:'outside'})).status).toBe(403)
    const owner={...user,session:{...user.session,role:'owner' as const}}
    expect((await call('',owner,{...input,projectId:'outside'})).status).toBe(403)
    const {job}=(await call('',user,input)).body as {job:ExecutionJob}
    for (const p of [{...worker,orgIds:['other']},{...user,session:{...user.session,organizationId:'other'}},
      {...user,session:{...user.session,projectMemberships:[]}}]) {
      for(const path of ['/'+job.id,'/'+job.id+'/events']) expect((await call(path,p,{},'GET')).status).toBe(403)
    }
    expect((await call('/missing',user,{},'GET')).status).toBe(404)
    expect((await call('/claim',user,{leaseDurationMs:1000})).status).toBe(403)
    expect((await call('/claim',{...worker,permissions:[]},{})).status).toBe(403)
    expect((await call('/claim',worker,{leaseDurationMs:1000,filter:{orgId:'other'}})).status).toBe(403)
    expect((await call('/claim',{...worker,orgIds:['other']},{leaseDurationMs:1000})).body).toEqual({job:null})
  })
  it('serves enqueue, replay, claim, heartbeat, completion and ordered audit lookup',async()=>{
    const {call}=setup()
    expect((await call('',user,input)).status).toBe(201)
    expect((await call('',user,input)).body).toMatchObject({created:false})
    expect(await call('',user,{...input,payload:{x:false}})).toMatchObject({status:409,body:{code:'IDEMPOTENCY_CONFLICT'}})
    expect((await call('/claim',worker,{workerId:'spoof',leaseDurationMs:1000})).status).toBe(403)
    const claim=await call('/claim',worker,{leaseDurationMs:10_000})
    const {job}=claim.body as {job:ExecutionJob}
    const path='/'+job.id
    const fence={leaseEpoch:job.leaseEpoch,inputDigest:job.inputDigest}
    expect((await call(path+'/heartbeat',worker,{...fence,workerId:'spoof',leaseDurationMs:100})).status).toBe(403)
    expect((await call(path+'/heartbeat',worker,{...fence,leaseDurationMs:10_000})).status).toBe(200)
    const receipt={...fence,resultDigest:await digestExecutionJson({ok:true}),resultSummary:{ok:true}}
    expect(await call(path+'/complete',worker,{...receipt,leaseEpoch:5})).toMatchObject({status:409,body:{error:'fenced',code:'FENCED'}})
    expect((await call(path+'/complete',worker,receipt)).body).toMatchObject({job:{status:'completed'}})
    expect((await call(path,user,{},'GET')).body).toMatchObject({job:{resultDigest:receipt.resultDigest}})
    expect((await call(path+'/events',worker,{},'GET')).body).toMatchObject({events:
      ['enqueued','claimed','heartbeat','fenced_rejection','completed'].map(eventType=>({eventType}))})
  })
  it('rejects invalid input, ignores submitted clocks, scopes reconciliation and records failure',async()=>{
    const {call}=setup()
    await call('',user,input)
    const claim=await call('/claim',worker,{leaseDurationMs:10_000})
    const {job}=claim.body as {job:ExecutionJob}
    const path='/'+job.id+'/fail'
    const failure={errorCode:'EXIT',errorMessage:'error',inputDigest:job.inputDigest,leaseEpoch:1}
    expect((await call(path,worker,{...failure,retryable:'yes'})).status).toBe(400)
    expect((await call(path,{...worker,orgIds:['other']},failure)).status).toBe(403)
    expect((await call('/reconcile',worker,{now:'2100-01-01'})).body).toMatchObject({processedCount:0})
    expect((await call('/reconcile',worker,{orgId:'other'})).status).toBe(403)
    expect((await call(path,worker,failure)).body).toMatchObject({job:{status:'failed',failureCode:'EXIT'}})
  })
})

describe('GET worker job collection', () => {
  it('isolates users, worker permissions, multi-org selection and project-scoped pages', async () => {
    const repo = new SeedExecutionJobRepository({projectExists:(org,project)=>project !== 'foreign' || org === 'other'})
    for (const [orgId, projectId, key] of [['org','p','1'],['org','hidden','2'],['org','p','3'],['other','p','4']] as const)
      await repo.enqueueExecutionJob({ orgId, projectId, idempotencyKey:key, payload:{}, sandboxMode:'docker', executorKind:'native' })
    const list = (principal: RequestPrincipal | WorkerPrincipal | null, query = '') =>
      resolveWorkerJobRoute('GET', '/api/worker/jobs', repo, {principal, searchParams: new URLSearchParams(query)})
    expect(await list(null)).toMatchObject({status:401})
    expect(await list(user,'orgId=other')).toMatchObject({status:403})
    expect(await list(user,'projectId=hidden')).toMatchObject({status:403})
    expect(await list({...worker, permissions:['claim']})).toMatchObject({status:403})
    expect(await list(worker,'orgId=other')).toMatchObject({status:403})
    expect(await list(worker,'projectId=foreign')).toMatchObject({status:403})
    expect(await list({...user,session:{...user.session,role:'owner'}},'projectId=foreign')).toMatchObject({status:403})
    expect(await list({...worker, orgIds:['org','other']})).toMatchObject({status:403})
    expect(await list({...worker,orgIds:['org','other']},'orgId=other')).toMatchObject({body:{jobs:[{orgId:'other'}]}})
    expect(await list(user,'status=queued')).toMatchObject({body:{jobs:[{projectId:'p'},{projectId:'p'}]}})
    expect(await list(worker,'projectId=p&limit=1&offset=1')).toMatchObject({body:{jobs:[{orgId:'org',projectId:'p'}]}})
    for (const query of ['status=bad','limit=-1','limit=0','offset=-1','limit=201','offset=1.5','limit=1&limit=2','status='])
      expect(await list(user,query)).toMatchObject({status:400})
  })
})

describe('worker budget admission', () => {
  const quote = { id: 'turn-1', projectId: 'spoof', model: 'deepseek-flash', providerId: 'deepseek',
    inputTokens: 1000, maxOutputTokens: 100, billingProvider: 'deepseek' }
  const usage = { inputTokens: 20, outputTokens: 5, cacheReadTokens: 4, cacheMissTokens: 16, cacheStatus: 'complete' }
  async function fixture() {
    const budget = createSeedTeamRepository()
    const session = (await budget.resolveBrowserSession('acct-demo-u-erich'))!
    await budget.saveRuntimeBudgetPolicy({ projectId: 'p-payments', enabled: true, monthlyLimitUsd: 1000,
      warningThresholdUsd: 800, currency: 'USD', updatedAt: new Date().toISOString() }, session)
    const principal: RequestPrincipal = { ...user, session }
    const jobs = new SeedExecutionJobRepository({projectExists: () => true})
    const workerForOrg: WorkerPrincipal = { ...worker, orgIds: [session.organizationId], permissions: ['heartbeat'] }
    const onAudit = vi.fn()
    const call = (path: string, who: WorkerJobRouteOptions['principal'], body: unknown) =>
      resolveWorkerJobRoute('POST', '/api/worker/jobs' + path, jobs, { budget, principal: who ?? null, body, onAudit,
        headers: { 'x-devflow-trace-id': ['trace-1'] } })
    const payload = { prompt: 'inspect', requestedByUserId: 'forged' }
    const submission = { ...input, orgId: session.organizationId, projectId: 'p-payments', requestedByUserId: 'forged',
      payload, inputDigest: await digestExecutionJson(payload) }
    const first = await call('', principal, submission)
    expect(first).toMatchObject({ status: 201, body: { job: { payload: { requestedByUserId: session.userId } } } })
    expect(await call('', principal, submission)).toMatchObject({ status: 200, body: { created: false } })
    const job = (await jobs.claimNextExecutionJob(worker.workerId, 15_000))!
    await expect(parseExecutionJobRecord(job)).resolves.toMatchObject({ inputDigest: job.inputDigest })
    const path = '/' + job.id + '/budget/'
    expect(await resolveWorkerJobRoute('POST', '/api/worker/jobs' + path + 'reserve', jobs)).toBeNull()
    return { jobs, budget, call, path, principal, workerForOrg, job, onAudit, session }
  }

  it('reserves and settles against the authenticated submitter with an identical trace across admission and audit', async () => {
    const { budget, call, path, workerForOrg, onAudit, session, job } = await fixture()
    const reserve = vi.spyOn(budget, 'reserveModelCall'), settle = vi.spyOn(budget, 'settleModelCall')
    const body = { leaseEpoch: 1, organizationId: 'other', userId: 'forged', quote }
    expect(await call(path + 'reserve', workerForOrg, body)).toMatchObject({ status: 200, body: { accepted: true, traceId: 'trace-1' } })
    const id = reserve.mock.calls[0]![0].id
    expect(reserve).toHaveBeenCalledWith(expect.objectContaining({ id, projectId: 'p-payments' }),
      { userId: session.userId, organizationId: session.organizationId, traceId: 'trace-1' },
      {jobId:job.id, workerId:workerForOrg.workerId, leaseEpoch:job.leaseEpoch})
    const settlement = { state: 'completed', id: quote.id, projectId: 'spoof', usage }
    expect(await call(path + 'settle', { ...workerForOrg, permissions: ['complete'] }, { leaseEpoch: 1, settlement }))
      .toEqual({ status: 200, body: { ok: true, traceId: 'trace-1' }, headers: { 'x-devflow-trace-id': 'trace-1' } })
    expect(settle).toHaveBeenCalledWith({ ...settlement, id, projectId: 'p-payments' }, reserve.mock.calls[0]![1], reserve.mock.calls[0]![2])
    expect(onAudit).toHaveBeenCalledWith(expect.objectContaining({ traceId: 'trace-1', workerId: worker.workerId, status: 200 }))
    vi.spyOn(budget.security, 'getQuota').mockRejectedValue(new Error('unavailable'))
    expect(await call(path + 'reserve', workerForOrg, { ...body, quote: { ...quote, id: 'next' } }))
      .toMatchObject({ status: 402, body: { accepted: false, orgQuota: { reason: 'quota_unavailable' }, decision: { blocksRun: true } } })
  })

  it('checks scope, permissions and active lease for both endpoints before accounting', async () => {
    const { call, path, principal, workerForOrg, jobs, budget, job } = await fixture()
    const reserve = vi.spyOn(budget, 'reserveModelCall'), settle = vi.spyOn(budget, 'settleModelCall')
    for (const suffix of ['reserve', 'settle']) {
      const route = path + suffix
      expect(await call(route, null, {})).toMatchObject({status:401})
      for (const p of [principal, {...workerForOrg, permissions:[]}, {...workerForOrg, orgIds:['other']}])
        expect(await call(route, p, {})).toMatchObject({status:403})
      expect(await call(route, {...workerForOrg, workerId:'other'}, {leaseEpoch:1})).toMatchObject({status:409,body:{code:'FENCED'}})
      expect(await call(route, workerForOrg, {leaseEpoch:2})).toMatchObject({status:409,body:{code:'FENCED'}})
      for (const change of [{leaseExpiresAt:new Date(0).toISOString()}, {status:'queued' as const}]) {
        vi.spyOn(jobs, 'getExecutionJob').mockResolvedValueOnce({ ...job, ...change })
        expect(await call(route, workerForOrg, {leaseEpoch:1})).toMatchObject({status:409,body:{code:'FENCED'}})
      }
    }
    expect(await call(path + 'settle', workerForOrg, { leaseEpoch: 1, settlement: { id:'turn-1', state:'cancelled' } }))
      .toMatchObject({status:400})
    expect(reserve).not.toHaveBeenCalled()
    expect(settle).not.toHaveBeenCalled()
  })

  it('rejects any usage attached to not_sent before calling the ledger', async () => {
    const { call, path, workerForOrg, budget } = await fixture()
    const settle = vi.spyOn(budget, 'settleModelCall')
    for (const reported of [usage, { inputTokens: 0, outputTokens: 0 }, {}])
      expect(await call(path + 'settle', workerForOrg, { leaseEpoch: 1, settlement: { id: quote.id, state: 'not_sent', usage: reported } }))
        .toMatchObject({ status: 400, body: { code: 'INVALID_INPUT' } })
    expect(settle).not.toHaveBeenCalled()
  })

  it('maps missing, duplicate and conflicting calls while propagating unexpected repository errors', async () => {
    const { call, path, workerForOrg, budget } = await fixture()
    const reserve = () => call(path + 'reserve', workerForOrg, { leaseEpoch: 1, quote })
    const settle = (state: string) => call(path + 'settle', workerForOrg, { leaseEpoch: 1, settlement: { id: quote.id, state } })
    expect(await settle('not_sent')).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } })
    expect(await reserve()).toMatchObject({ status: 200 })
    expect(await reserve()).toMatchObject({ status: 409, body: { code: 'INVALID_STATE' } })
    expect(await settle('not_sent')).toMatchObject({ status: 200 })
    expect(await settle('completed')).toMatchObject({ status: 409, body: { code: 'INVALID_STATE' } })
    const dbError = new Error('database connection lost')
    vi.spyOn(budget, 'settleModelCall').mockRejectedValueOnce(new Error('Model call settlement is immutable')).mockRejectedValueOnce(dbError)
    vi.spyOn(budget, 'reserveModelCall').mockRejectedValueOnce(dbError)
    expect(await settle('completed')).toMatchObject({ status: 409, body: { code: 'INVALID_STATE' } })
    await expect(reserve()).rejects.toBe(dbError)
    await expect(settle('completed')).rejects.toBe(dbError)
  })

  it('checks live authorization only on reserve and permits settlement after revocation', async () => {
    const { jobs, path, workerForOrg, budget, session } = await fixture()
    const authorizeReserve = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new TenantAccessError(403, 'forbidden', 'Inactive member'))
    const reserveModelCall = vi.spyOn(budget, 'reserveModelCall')
    const guardedBudget = Object.assign(budget, { authorizeReserve })
    const post = (action: string, data: unknown) => resolveWorkerJobRoute('POST', '/api/worker/jobs' + path + action, jobs, {
      principal: workerForOrg, budget: guardedBudget, body: data,
    })
    expect(await post('reserve', { leaseEpoch: 1, quote })).toMatchObject({ status: 200 })
    expect(await post('reserve', { leaseEpoch: 1, quote: { ...quote, id: 'next' } })).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } })
    expect(await post('reserve', { leaseEpoch: 1, quote: { ...quote, id: 'next' } })).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } })
    expect(authorizeReserve).toHaveBeenCalledWith(session.organizationId, 'p-payments', session.userId)
    expect(await post('settle', { leaseEpoch: 1, settlement: { id: quote.id, state: 'completed', usage } })).toMatchObject({ status: 200 })
    expect(authorizeReserve).toHaveBeenCalledTimes(3)
    expect(reserveModelCall).toHaveBeenCalledOnce()
  })

  it('replaces a credential-shaped trace in the audit, response body and headers', async () => {
    const { jobs, job, workerForOrg, onAudit } = await fixture()
    const secret = 'github_pat_short'
    const result = await resolveWorkerJobRoute('GET', '/api/worker/jobs/' + job.id, jobs, {
      principal: { ...workerForOrg, permissions: ['read'] }, headers: { 'x-devflow-trace-id': secret }, onAudit,
    })
    const traceId = result?.headers?.['x-devflow-trace-id']
    expect(isValidTraceId(traceId)).toBe(true)
    expect(result).toMatchObject({ status: 200, body: { traceId } })
    expect(onAudit).toHaveBeenLastCalledWith(expect.objectContaining({ traceId }))
    expect(JSON.stringify([onAudit.mock.calls, result])).not.toContain(secret)
  })

  it('rejects legacy caller-supplied actor metadata and replaces an unsafe trace header', async () => {
    const {jobs, workerForOrg, budget, session} = await fixture()
    await jobs.enqueueExecutionJob({ orgId: session.organizationId, projectId:'p-payments', idempotencyKey:'old',
      executorKind:'native', sandboxMode:'docker', payload:{requestedByUserId:session.userId} })
    const legacy = (await jobs.claimNextExecutionJob(worker.workerId, 15_000))!
    const result = await resolveWorkerJobRoute('POST', '/api/worker/jobs/' + legacy.id + '/budget/reserve', jobs,
      { principal:workerForOrg, budget, traceId:'bad\r\ntrace', body:{quote,leaseEpoch:1} })
    expect(result).toMatchObject({status:409,body:{code:'INVALID_STATE'}})
    expect(isValidTraceId((result?.body as {traceId:string}).traceId)).toBe(true)
  })

  it('enforces live membership, org status, role, and Postgres SQL access checks via createWorkerBudgetAdapter', async () => {
    const repo = createSeedTeamRepository()
    const adapter = createWorkerBudgetAdapter(repo)
    expect(await adapter.authorizeReserve!('org-demo', 'p-payments', 'u-erich')).toBe(true)
    expect(await adapter.authorizeReserve!('org-demo', 'p-unknown', 'u-erich')).toBe(false)
    expect(await adapter.authorizeReserve!('org-other', 'p-payments', 'u-erich')).toBe(false)
    expect(await adapter.authorizeReserve!('bad org', 'p-payments', 'u-erich')).toBe(false)

    vi.spyOn(repo.security, 'activeMember').mockResolvedValueOnce({
      source: 'authenticated', authAccountId: 'acct-demo-u-yu', organizationId: 'org-demo', userId: 'u-yu',
      role: 'member', organizationStatus: 'archived', projectMemberships: [{ projectId: 'p-payments', userId: 'u-yu', role: 'member' }],
    })
    expect(await adapter.authorizeReserve!('org-demo', 'p-payments', 'u-yu')).toBe(false)

    vi.spyOn(repo.security, 'activeMember').mockResolvedValueOnce({
      source: 'authenticated', authAccountId: 'acct-demo-u-yu', organizationId: 'org-demo', userId: 'u-yu',
      role: 'member', organizationStatus: 'active', projectMemberships: [],
    })
    expect(await adapter.authorizeReserve!('org-demo', 'p-payments', 'u-yu')).toBe(false)

    const calls: { sql: string; params: unknown[] }[] = []
    const results: unknown[][] = [[{}], []]
    const query = async <T>(sql: string, params: unknown[] = []) => {
      calls.push({ sql, params })
      if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/.test(sql)) return []
      return (results.shift() ?? []) as T[]
    }
    const db: TeamDbRepositoryClient = { query, checkout: async () => ({ query, release: () => {} }), close: async () => {} }
    const pgSecurity = createTenantSecurityRepository(db, async () => null)
    const pgAdapter = createWorkerBudgetAdapter({
      reserveModelCall: repo.reserveModelCall,
      settleModelCall: repo.settleModelCall,
      security: pgSecurity,
    })
    expect(await pgAdapter.authorizeReserve!('org-demo', 'p-payments', 'u-yu')).toBe(true)
    expect(await pgAdapter.authorizeReserve!('org-demo', 'p-payments', 'u-yu')).toBe(false)
    expect(await pgAdapter.authorizeReserve!('bad org', 'p-payments', 'u-yu')).toBe(false)
    const accessQueries = calls.filter(c => c.sql.includes('FROM projects p'))
    expect(accessQueries).toHaveLength(2)
    expect(accessQueries[0]?.sql).toContain("o.status='active' AND m.status='active'")
    expect(accessQueries[0]?.sql).toContain('FOR SHARE OF pm')
  })
})

it('binds verified delivery jobs to a Docker plan, its candidate evidence and the current lease', async () => {
  const { call } = setup()
  const deliveryDigest = 'a'.repeat(64)
  const submission = { ...input, payload: { prompt: 'Fix CLI', deliveryDigest } }
  expect((await call('', user, { ...submission, sandboxMode: 'local_readonly' })).status).toBe(400)
  const { job } = (await call('', user, submission)).body as { job: ExecutionJob }
  await call('/claim', worker, { leaseDurationMs: 30_000 })
  const complete = async (verification: unknown, digest?: string) => {
    const resultSummary = { verification }
    return call('/' + job.id + '/complete', worker, { inputDigest: job.inputDigest, leaseEpoch: 1, resultSummary,
      resultDigest: digest ?? await digestExecutionJson(resultSummary) })
  }
  const proof = { status: 'passed', deliveryDigest, artifactDigest: 'c'.repeat(64), leaseEpoch: 1,
    cases: [{ id: 'C1', criterionId: 'AC1', kind: 'change', passed: true }] }
  for (const partial of [{}, { ...proof, coverage:{total:2,executed:1,criteria:1,skipped:['C2'],focused:['C1']} },
    { ...proof, cases:[{ ...proof.cases[0],layer:'other' }] },
    { ...proof, cases: [] }, { ...proof, leaseEpoch: 2 },
    { ...proof, deliveryDigest: 'b'.repeat(64) }, { ...proof, cases: [{...proof.cases[0], passed:false}] }])
    expect((await complete(partial)).status).toBe(400)
  expect((await complete(proof, 'e'.repeat(64))).status).toBe(400)
  expect((await complete(proof)).status).toBe(200)
})

it('discloses only settled lesson references to the lease holder and only accepts versioned owner reviews', async () => {
  const { call } = setup()
  const owner: RequestPrincipal = { ...user, session: { ...user.session, role:'owner', userId:'owner' } }
  const deliveryDigest = 'a'.repeat(64)
  const create = async (idempotencyKey: string) => {
    const { job } = (await call('', user, { ...input, idempotencyKey,
      payload: { prompt:'private source prompt', deliveryDigest } })).body as { job: ExecutionJob }
    await call('/claim', worker, { leaseDurationMs:30_000 })
    return { path:'/' + job.id, fence:{ inputDigest:job.inputDigest, leaseEpoch:1 } }
  }
  const first = await create('first')
  const review = first.path + '/lesson'
  const action = { action:'quarantine', expectedRevision:0 }
  expect((await call(review,owner,action)).status).toBe(409)
  const verification = { status:'passed', deliveryDigest, artifactDigest:'c'.repeat(64), leaseEpoch:1,
    cases:[{ id:'A.1', criterionId:'A', kind:'change', passed:true }],
    repairs:[{ failed:[{id:'A.1'}, {id:'private-failure'}] }] }
  const resultSummary = { verification, note:'private note' }
  expect((await call(first.path+'/complete',worker,{...first.fence, resultSummary,
    resultDigest:await digestExecutionJson(resultSummary)})).status).toBe(200)
  const next = await create('repeat')
  const path = next.path+'/context'
  for (const principal of [user,{ ...worker, orgIds:['else'] }, { ...worker, permissions:['read'] as const }])
    expect((await call(path,principal,next.fence)).status).toBe(403)
  for (const [principal,body] of [[{...worker,workerId:'stale'},next.fence],
    [worker,{...next.fence,leaseEpoch:2}],[worker,{...next.fence,inputDigest:'d'.repeat(64)}]] as const)
    expect((await call(path,principal,body)).status).toBe(409)
  const context = () => call(path,worker,next.fence).then(r=>r.body)
  const before = await context()
  expect(before).toMatchObject({ evidence:[{ id:first.path.slice(1),repaired:['A.1'] }],quarantined:0 })
  expect(JSON.stringify(before)).not.toContain('private')
  for (const principal of [worker,user,{...owner,session:{...owner.session,organizationId:'else'}}])
    expect((await call(review,principal,action)).status).toBe(403)
  expect((await call(review,owner,{...action, reviewer:'attacker'})).status).toBe(400)
  expect((await call(review,owner,action)).body).toMatchObject({ revision:1, quarantined:true })
  expect(await context()).toMatchObject({ evidence:[],quarantined:1 })
  expect((await call(review,owner,{...action,action:'restore'})).status).toBe(409)
  expect((await call(review,owner,{action:'restore',expectedRevision:1})).status).toBe(200)
  expect(await context()).toEqual(before)
  const events = (await call(first.path+'/events',owner,{},'GET')).body as {events:unknown[]}
  expect(events.events.slice(-2)).toMatchObject([
    {eventType:'lesson_quarantined',detail:{reviewer:'owner',revision:1}},
    {eventType:'lesson_restored',detail:{reviewer:'owner',revision:2}},
  ])
})
