// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { digestExecutionJson, type ExecutionJob } from '@ai-devflow/shared'
import type { RequestPrincipal } from '../auth/request-auth'
import { SeedExecutionJobRepository } from '../repositories/seed-execution-job-repository'
import { resolveWorkerJobRoute, type WorkerPrincipal } from './worker-job-routes'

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
