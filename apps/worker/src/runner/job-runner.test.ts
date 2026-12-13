// @vitest-environment node
import http from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { digestExecutionJson, type EnqueueExecutionJobInput, type ExecutionJob, type ExecutionJobEvent, type ExecutionJobQueue } from '@ai-devflow/shared'
import { JobRunner, type JobRunnerOptions, type TaskExecutionContext } from './job-runner'
import { HttpExecutionJobQueue, EgressCredentialProxy, LocalReadOnlySandboxProvider, createCloudNativeExecutor,
  runCostRollupJob, verifyRunToken, type CloudBudgetClient, type SandboxProvider } from '../index'

// Cross-package integration fixtures load only in Vitest. The worker build has no API dependency.
const seedPath = '../../../api/src/repositories/seed-execution-job-repository'
const routePath = '../../../api/src/routes/worker-job-routes'
interface FixtureQueue extends ExecutionJobQueue {
  enqueueExecutionJob(input: EnqueueExecutionJobInput, submittedBy?:string, traceId?:string): Promise<{job:ExecutionJob}>
  getExecutionJob(id: string): Promise<ExecutionJob | null>
  listExecutionJobEvents(id: string): Promise<ExecutionJobEvent[]>
}
const {SeedExecutionJobRepository} = await import(seedPath) as {SeedExecutionJobRepository: new(options:{
  projectExists:()=>boolean;now:()=>Date
})=>FixtureQueue}
const {resolveWorkerJobRoute} = await import(routePath)
const input:EnqueueExecutionJobInput = {orgId:'org',projectId:'project',idempotencyKey:'key',sandboxMode:'local_readonly',
  executorKind:'command',payload:{argv:['pwd']}}
const signingSecret='a-host-only-signing-secret-of-at-least-32'
let workspacePath:string
const cleanup:(()=>Promise<void>)[]=[]
beforeEach(async()=>{workspacePath=await mkdtemp(fileURLToPath(new URL('./.runner-test-',import.meta.url)))})
afterEach(async()=>{ for(const close of cleanup.splice(0).reverse()) await close(); await rm(workspacePath,{recursive:true,force:true}); vi.restoreAllMocks() })
async function listener(handler:http.RequestListener) {
  const server=http.createServer(handler)
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  cleanup.push(async()=>{const closed=once(server,'close');server.close();server.closeAllConnections();await closed})
  const addr=server.address()
  if(!addr || typeof addr==='string') throw new Error('TCP required')
  return 'http://127.0.0.1:'+addr.port
}
function deferred<T>() {
  let resolve!: (value:T)=>void
  const promise=new Promise<T>(onResolve=>{resolve=onResolve})
  return {promise,resolve}
}
function setup(now=()=>new Date()) {
  const queue=new SeedExecutionJobRepository({projectExists:()=>true,now})
  const sandbox=new LocalReadOnlySandboxProvider()
  const options:JobRunnerOptions={queue,sandbox,leaseDurationMs:600,taskTimeoutMs:2000,workerId:'worker',signingSecret,
    workspaceFor:()=>workspacePath,egressFor:()=>({allowedHosts:['127.0.0.1'],allowedScopes:['llm:openai']}),proxyUrl:'http://proxy'}
  return {queue,sandbox,options}
}
describe('cloud job runner',()=>{
  it('does not pass an empty-capability bearer to ordinary command sandboxes',async()=>{
    const {queue,sandbox,options}=setup()
    await queue.enqueueExecutionJob(input)
    const acquire=vi.spyOn(sandbox,'acquire')
    const runner=new JobRunner({...options,egressFor:()=>({allowedScopes:[],allowedHosts:[]})})
    expect(await runner.runOnce()).toMatchObject({outcome:'completed'})
    expect(Object.keys(acquire.mock.calls[0]![0].env ?? {})).not.toContain('DEVFLOW_RUN_TOKEN')
  })
  it('retains measured CPU and the largest observed container peak across retries, ignoring task claims', async () => {
    const { queue, options, sandbox } = setup()
    const { job } = await queue.enqueueExecutionJob(input)
    const measured = Object.assign(sandbox, { measure: async () => ({ cpuUsec: 30, memoryPeakBytes: 40 }) })
    const runner = new JobRunner({ ...options, sandbox: measured, taskExecutor: async ctx => {
      ctx.recordContainer?.({ cpuUsec: 20, memoryPeakBytes: 90 })
      ctx.recordContainer?.(null)
      return { compute: { cpuUsec: 1000 } }
    } })
    expect(await runner.runOnce()).toMatchObject({ outcome: 'completed' })
    const compute = { cpuUsec: 50, memoryPeakBytes: 90, measured: 2, containers: 3 }
    expect((await queue.getExecutionJob(job.id))?.resultSummary?.compute).toMatchObject(compute)
    expect((await queue.listExecutionJobEvents(job.id)).at(-1)?.detail.compute).toMatchObject(compute)
  })
  it('fills available slots on demand, drains without cancelling and cannot exceed the worker ceiling', async () => {
    const { queue, options } = setup()
    for (let i = 0; i < 4; i++) await queue.enqueueExecutionJob({ ...input, idempotencyKey: 'task-' + i })
    const gate = deferred<void>()
    const active = new Set<string>(), completed = new Set<string>()
    let peak = 0
    const runner = new JobRunner({ ...options, maxConcurrency: 3, pollIntervalMs: 10,
      taskExecutor: async ({ job }) => {
        active.add(job.id)
        peak = Math.max(peak, active.size)
        await gate.promise
        active.delete(job.id)
        return { ok: true }
      },
      onEvent: event => { if (event.outcome === 'completed') completed.add(event.jobId!) },
    })
    expect(() => new JobRunner({ ...options, maxConcurrency: 33 })).toThrow()
    runner.start()
    try {
      await vi.waitFor(() => expect(active.size).toBe(3))
      expect(await queue.claimableExecutionJobs!({})).toBe(1)
      gate.resolve()
      await vi.waitFor(() => expect(completed.size).toBe(4))
      expect(peak).toBe(3)
      expect(active.size).toBe(0)
      expect(await queue.claimableExecutionJobs!({})).toBe(0)
    } finally { gate.resolve(); await runner.stop() }
  })
  it('releases a committed reservation after a lost HTTP response and a transient settlement failure', async () => {
    const { queue, options } = setup()
    const held = new Set<string>(), calls: string[] = [], settled: unknown[] = []
    const api = await listener(async (req,res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      if (req.url?.endsWith('/reserve')) {
        calls.push('reserve')
        held.add(body.quote.id)
        req.socket.destroy()
        return
      }
      calls.push('settle')
      settled.push(body.settlement)
      if (settled.length === 1) { res.writeHead(503).end(); return }
      const released = body.settlement.state === 'not_sent' && held.delete(body.settlement.id)
      res.end(JSON.stringify({ ok: released }))
    })
    const upstream = vi.fn<http.RequestListener>((_,res) => res.end())
    const {job} = await queue.enqueueExecutionJob({...input,executorKind:'native',payload:{prompt:'test'}})
    const native = createCloudNativeExecutor({provider:'openai', model:'mock'})
    const runner = new JobRunner({...options, proxyUrl:await listener(upstream),
      budgetClient:new HttpExecutionJobQueue(api, () => 'fixture-bearer').budgetClient,
      taskExecutor:async ctx => (await native(ctx)).resultSummary})
    expect(await runner.runOnce()).toMatchObject({outcome:'failed'})
    expect(calls).toEqual(['reserve','settle','settle'])
    expect(settled[0]).toEqual(settled[1])
    expect(held.size).toBe(0)
    expect(upstream).not.toHaveBeenCalled()
    const failed = await queue.getExecutionJob(job.id)
    expect(failed?.failureCode).toBe('BUDGET_BLOCKED')
    expect(failed?.resultSummary).not.toHaveProperty('unsettledCall')
  })

  it('fails a stopped native job with its in-flight mutation recorded before lease release', async () => {
    const {queue,options} = setup()
    const entered = deferred<void>(), finish = deferred<void>()
    const writeFile = vi.fn(() => { entered.resolve(); return finish.promise })
    const sandbox: SandboxProvider = { kind:'docker', acquire:async () => ({id:'sandbox'}), release:async () => {},
      exec:async () => ({exitCode:0,timedOut:false,stdout:'{}',stderr:'',truncated:false}), readFile:vi.fn(), writeFile }
    const call = {type:'function', id:'t', function:{name:'write_file',arguments:JSON.stringify({path:'a',content:'x'})}}
    const proxyUrl = await listener((_,res) => res.end(JSON.stringify({choices:[
      {finish_reason:'tool_calls', message:{role:'assistant', tool_calls:[call]}}]})))
    const native = createCloudNativeExecutor({provider:'openai',model:'mock'})
    const {job} = await queue.enqueueExecutionJob({...input,sandboxMode:'docker',executorKind:'native',payload:{prompt:'edit'}})
    const stop = new AbortController()
    const running = new JobRunner({...options,sandbox,proxyUrl,taskExecutor:async ctx => (await native(ctx)).resultSummary}).runOnce(stop.signal)
    await entered.promise
    stop.abort()
    await expect(running).resolves.toMatchObject({outcome:'failed'})
    expect(await queue.getExecutionJob(job.id)).toMatchObject({status:'failed',failureCode:'WORKER_STOPPED',
      resultSummary:{toolTimeoutDecisions:[{toolName:'write_file',deliveryState:'unknown_delivery',action:'probe_or_confirm',retry:false}]}})
    expect(await queue.claimNextExecutionJob('other',1000)).toBeNull()
    finish.resolve()
    expect(writeFile).toHaveBeenCalledOnce()
  })

  it.each(['reserve','settle'] as const)('preserves outstanding %s accounting in the failed job, including on stop', async phase => {
    const {queue,sandbox,options} = setup()
    const stop = new AbortController()
    const acquire = vi.spyOn(sandbox,'acquire')
    const budget = {
      reserve: vi.fn<CloudBudgetClient['reserve']>(async () => {
        if (phase === 'reserve') throw new Error('lost acknowledgement')
        return {accepted:true}
      }),
      settle: vi.fn<CloudBudgetClient['settle']>(async () => { stop.abort(); throw new Error('accounting offline') }),
    }
    const upstream = vi.fn<http.RequestListener>((_,res) => res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'done'}}],
      usage:{prompt_tokens:11,completion_tokens:4,prompt_tokens_details:{cached_tokens:2}}})))
    const native = createCloudNativeExecutor({provider:'openai',model:'mock',budgetClient:budget})
    const {job} = await queue.enqueueExecutionJob({...input,executorKind:'native',payload:{prompt:'test'}})
    const runner = new JobRunner({...options,proxyUrl:await listener(upstream),taskExecutor:async ctx => (await native(ctx)).resultSummary})
    expect(await runner.runOnce(stop.signal)).toMatchObject({outcome:'failed'})
    const [quote] = budget.reserve.mock.calls[0]!
    const settlement = budget.settle.mock.calls[0]![0]
    expect(budget.settle.mock.calls).toEqual([[settlement],[settlement]])
    expect(settlement).toMatchObject(phase === 'reserve' ? {state:'not_sent'} :
      {state:'completed',usage:{inputTokens:11,outputTokens:4,cacheReadTokens:2}})
    expect(settlement.id).toBe(quote.id)
    expect((await queue.getExecutionJob(job.id))?.resultSummary?.unsettledCall).toEqual({callId:quote.id,settlement})
    expect(upstream).toHaveBeenCalledTimes(phase === 'reserve' ? 0 : 1)
    expect(acquire.mock.calls[0]![0].env).not.toHaveProperty('DEVFLOW_RUN_TOKEN')
  })
  it('claims over HTTP, renews the lease, calls the live credential proxy, releases and settles the canonical result',async()=>{
    const {queue,sandbox,options}=setup()
    const realKey='sk-host-only-upstream-key'
    const upstream=vi.fn<http.RequestListener>((req,res)=>{
      if(req.headers.authorization!=='Bearer '+realKey || req.headers['x-devflow-run-token']) {res.writeHead(401);res.end();return}
      res.end('model result')
    })
    const origin=await listener(upstream)
    const proxy=new EgressCredentialProxy({signingSecret,credentialStore:{getCredential:()=>realKey},allowLoopbackTestUpstreams:true,testUpstreamOverrides:{openai:origin}})
    const proxyUrl=await proxy.listen()
    cleanup.push(()=>proxy.close())
    const bearer='host-only-worker-authentication'
    const traces: Array<[string, unknown]> = []
    const api=await listener(async(req,res)=>{
      traces.push([req.url!, req.headers['x-devflow-trace-id']])
      const chunks=[]
      for await(const chunk of req) chunks.push(chunk)
      const body=JSON.parse(Buffer.concat(chunks).toString())
      const principal=req.headers.authorization==='Bearer '+bearer ?
        {kind:'worker',workerId:'worker',orgIds:['org'],permissions:['claim','heartbeat','complete','fail','reconcile']} : null
      const result=await resolveWorkerJobRoute(req.method,req.url,queue,{principal,body,headers:req.headers})
      res.writeHead(result.status,{'content-type':'application/json'});res.end(JSON.stringify(result.body))
    })
    const transport=new HttpExecutionJobQueue(api,()=>bearer)
    const acquired=vi.spyOn(sandbox,'acquire'), released=vi.spyOn(sandbox,'release')
    const {job}=await queue.enqueueExecutionJob(input, undefined, 'origin-correlation')
    const runner=new JobRunner({...options,queue:transport,proxyUrl,taskExecutor:async context=>{
      expect(verifyRunToken(context.runToken,signingSecret)).toMatchObject({orgId:'org',projectId:'project',runId:job.id,allowedHosts:['127.0.0.1'],allowedScopes:['llm:openai']})
      await vi.waitFor(async()=>expect((await queue.listExecutionJobEvents(job.id)).some(e=>e.eventType==='heartbeat')).toBe(true))
      const pwd=await context.sandbox.exec(context.handle,{argv:['pwd'],signal:context.signal})
      expect(pwd.exitCode).toBe(0)
      const response=await fetch(context.proxyUrl+'/v1/llm/openai/v1/responses',{method:'POST',headers:{
        'x-devflow-run-token':context.runToken,'x-devflow-trace-id':context.trace!.traceId},signal:context.signal})
      if(!response.ok) throw new Error('Unexpected proxy status')
      return {reply:await response.text(),exitCode:pwd.exitCode}
    }})
    expect(await runner.runOnce()).toEqual({outcome:'completed',jobId:job.id})
    expect(released).toHaveBeenCalledOnce()
    const env=acquired.mock.calls[0]![0].env!
    expect(Object.keys(env).sort()).toEqual(['DEVFLOW_PROXY_URL','DEVFLOW_RUN_TOKEN'])
    expect(JSON.stringify(env)).not.toContain(realKey)
    expect(JSON.stringify(env)).not.toContain(bearer)
    expect(upstream).toHaveBeenCalledOnce()
    const completed = await queue.getExecutionJob(job.id)
    const summary = completed!.resultSummary!
    expect(summary).toMatchObject({reply:'model result',exitCode:0,traceId:expect.any(String),timing:{totalMs:expect.any(Number)}})
    expect(proxy.getAuditRecords()).toMatchObject([{runId:job.id,decision:'allow',traceId:summary.traceId}])
    expect(summary.traceId).toBe('origin-correlation')
    // Polling happens before the next job is known. Everything scoped to
    // that job, including renewals, uses its original ingress id.
    expect(traces[0]![0]).toContain('/claim')
    expect(traces.slice(1).every(([,id]) => id === summary.traceId)).toBe(true)
    expect(summary.operations).toMatchObject([{operation:'container_acquire'},{operation:'container_release'}])
    expect(completed).toMatchObject({status:'completed',resultDigest:await digestExecutionJson(summary)})
    const events=(await queue.listExecutionJobEvents(job.id)).map(e=>e.eventType)
    expect(events.slice(0,2)).toEqual(['enqueued','claimed'])
    expect(events).toContain('heartbeat')
    expect(events.at(-1)).toBe('completed')
    expect(await runner.runReconcileOnce()).toMatchObject({processedCount:0})
    expect(await runner.runOnce()).toEqual({outcome:'idle'})
  })
  it.each(['crash','timeout','acquire','release'] as const)('records %s failures and closes acquired resources',async mode=>{
    const {queue,sandbox,options}=setup()
    const {job}=await queue.enqueueExecutionJob(input)
    const released=vi.spyOn(sandbox,'release')
    if(mode==='release') {
      const close=LocalReadOnlySandboxProvider.prototype.release.bind(sandbox)
      released.mockImplementationOnce(async handle=>{await close(handle);throw new Error('cleanup failure')})
    }
    if(mode==='acquire') vi.spyOn(sandbox,'acquire').mockRejectedValueOnce(new Error('acquire failure'))
    const runner=new JobRunner({...options,taskTimeoutMs:mode==='timeout'?50:2000,taskExecutor:async()=>{
      if(mode==='timeout') return new Promise<never>(()=>{})
      if(mode==='crash') throw new Error('sensitive exception contents')
      return {ok:true}
    }})
    expect(await runner.runOnce()).toMatchObject({outcome:'failed'})
    expect(released).toHaveBeenCalledTimes(mode==='acquire'?0:1)
    expect(await queue.getExecutionJob(job.id)).toMatchObject({status:'failed',failureCode:mode==='timeout'?'TASK_TIMEOUT':mode==='release'?'SANDBOX_RELEASE_FAILED':'TASK_FAILED'})
    expect(JSON.stringify(await queue.getExecutionJob(job.id))).not.toContain('sensitive exception')
  })
  it.each(['heartbeat','completion'] as const)('fences a delayed worker at %s after a new worker completes',async mode=>{
    let clock=Date.now()
    const {queue,options}=setup(()=>new Date(clock))
    const {job}=await queue.enqueueExecutionJob(input)
    const acquired=deferred<TaskExecutionContext>()
    const resume=deferred<{winner:string}>()
    const release=vi.spyOn(options.sandbox,'release')
    const workerA=new JobRunner({...options,workerId:'A',leaseDurationMs:mode==='heartbeat'?180:6000,taskExecutor:async ctx=>{
      acquired.resolve(ctx)
      return resume.promise
    }})
    const workerB=new JobRunner({...options,workerId:'B',taskExecutor:async()=>({winner:'B'})})
    const late=workerA.runOnce()
    const ctx=await acquired.promise
    clock+=mode==='heartbeat'?181:6001
    expect(await workerB.runReconcileOnce(new Date(clock))).toMatchObject({requeuedJobIds:[job.id]})
    expect(await workerB.runOnce()).toMatchObject({outcome:'completed'})
    if(mode==='completion') resume.resolve({winner:'A'})
    expect(await late).toMatchObject({outcome:'fenced'})
    if(mode==='heartbeat') expect(ctx.signal.aborted).toBe(true)
    resume.resolve({winner:'A'})
    expect(release).toHaveBeenCalledTimes(2)
    expect(await queue.getExecutionJob(job.id)).toMatchObject({status:'completed',leaseEpoch:2,resultSummary:{winner:'B'}})
    expect((await queue.listExecutionJobEvents(job.id)).at(-1)?.eventType).toBe('fenced_rejection')
  })
  it('polls and reconciles periodically, stops in-flight work, and preserves the cost rollup entry point',async()=>{
    const {queue,options}=setup()
    const {job}=await queue.enqueueExecutionJob(input)
    const reconcile=vi.spyOn(queue,'reconcileExpiredLeases')
    const acquired=deferred<void>()
    const runner=new JobRunner({...options,pollIntervalMs:5,reconcileIntervalMs:10,taskExecutor:async()=>{
      acquired.resolve()
      return new Promise<never>(()=>{})
    }})
    runner.start();runner.start()
    await acquired.promise
    await vi.waitFor(()=>expect(reconcile.mock.calls.length).toBeGreaterThan(1))
    await runner.stop()
    const count=reconcile.mock.calls.length
    await delay(30)
    expect(reconcile.mock.calls).toHaveLength(count)
    expect(await queue.getExecutionJob(job.id)).toMatchObject({status:'queued',failureCode:'WORKER_STOPPED'})
    expect(runCostRollupJob()).toMatchObject({projectCost:[],memberCost:[]})
  })
  it.each([
    { config: {}, expected: 300_000 },
    { config: { taskTimeoutMs: 75_000 }, expected: 75_000 },
  ])('passes the $expected ms task timeout to the default sandbox command', async ({ config, expected }) => {
    const { queue, sandbox, options } = setup()
    const { taskTimeoutMs: _fixtureTimeout, ...defaults } = options
    const exec = vi.spyOn(sandbox, 'exec')
    const runner = new JobRunner({ ...defaults, ...config })
    await queue.enqueueExecutionJob(input)
    expect(await runner.runOnce()).toMatchObject({ outcome: 'completed' })
    expect(exec).toHaveBeenCalledWith(expect.anything(), {
      argv: ['pwd'], timeoutMs: expected, signal: expect.any(AbortSignal),
    })
  })
  it('runs the default sandbox command and handles a non-zero or disallowed command as failure',async()=>{
    const {queue,options}=setup()
    const runner=new JobRunner(options)
    const {job}=await queue.enqueueExecutionJob(input)
    expect(await runner.runOnce()).toMatchObject({outcome:'completed'})
    expect((await queue.getExecutionJob(job.id))?.resultSummary).toMatchObject({exitCode:0})
    await queue.enqueueExecutionJob({...input,idempotencyKey:'invalid',payload:{argv:['sh']}})
    expect(await runner.runOnce()).toMatchObject({outcome:'failed'})
  })
})
