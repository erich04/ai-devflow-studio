// @vitest-environment node
import http from 'node:http'
import { once } from 'node:events'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { digestExecutionJson, type EnqueueExecutionJobInput, type ExecutionJob, type ModelCallSettlement } from '@ai-devflow/shared'
import { runCloudWorkerCli, startCloudWorkerDaemon } from './daemon'
import { LocalReadOnlySandboxProvider } from './sandbox/local-readonly-sandbox-provider'

const seedModule = '../../api/src/repositories/seed-execution-job-repository'
const routeModule = '../../api/src/routes/worker-job-routes'
const authModule = '../../api/src/auth/worker-auth'
const { SeedExecutionJobRepository } = await import(seedModule)
const { resolveWorkerJobRoute } = await import(routeModule)
const { mintWorkerToken, createWorkerPrincipalResolver } = await import(authModule)
const closes: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); vi.restoreAllMocks() })
async function server(handler: http.RequestListener) {
  const listener = http.createServer(handler)
  listener.listen(0,'127.0.0.1')
  await once(listener,'listening')
  const address = listener.address()
  if (!address || typeof address === 'string') throw new Error('TCP required')
  closes.push(async () => { const closed = once(listener,'close'); listener.close(); listener.closeAllConnections(); await closed })
  return 'http://127.0.0.1:' + address.port
}

async function fixture(hang: boolean, fail = false, budgetMode?: 'accept' | 'block' | 'missing') {
  const root = await mkdtemp(path.join(tmpdir(),'devflow-daemon-'))
  closes.push(() => rm(root,{force:true,recursive:true}))
  const repo = new SeedExecutionJobRepository({projectExists:()=>true})
  const input: EnqueueExecutionJobInput = { orgId:'org',projectId:'proj',sandboxMode:'local_readonly',executorKind:'native',
    idempotencyKey:'native',payload:{prompt:'Inspect workspace'} }
  const {job} = await repo.enqueueExecutionJob({...input, ...(budgetMode && {requestedByUserId:'u-enqueue'})}) as {job:ExecutionJob}
  const {job:command} = await repo.enqueueExecutionJob({...input,executorKind:'command',idempotencyKey:'command',payload:{argv:['ls']}}) as {job:ExecutionJob}
  const secret = 'daemon-worker-signing-fixture-32-bytes'
  const bearer = mintWorkerToken({workerId:'w',orgIds:['org'],permissions:['claim','heartbeat','complete','fail','reconcile'],
    exp:Math.floor(Date.now()/1000)+60},secret)
  const worker = createWorkerPrincipalResolver({signingSecret:secret})
  const apiHeaders: http.IncomingHttpHeaders[] = []
  const apiCalls: Array<{path:string;traceId:unknown}> = []
  const budget = {
    reserveModelCall: vi.fn(async () => ({ accepted:budgetMode !== 'block', decision:{blocksRun:budgetMode === 'block'},
      orgQuota:{reason:budgetMode === 'block' ? 'concurrency' : 'allowed',warning:false} })),
    settleModelCall: vi.fn(async (_settlement: ModelCallSettlement) => ({status:'settled'})),
  }
  const api = await server(async (req,res) => {
    apiHeaders.push(req.headers)
    apiCalls.push({path:req.url!,traceId:req.headers['x-devflow-trace-id']})
    const chunks = []
    for await (const part of req) chunks.push(part)
    const result = await resolveWorkerJobRoute(req.method,req.url,repo,{principal:worker(req.headers),body:JSON.parse(Buffer.concat(chunks).toString()),
      headers:req.headers, ...(budgetMode && budgetMode !== 'missing' && {budget})}) ?? {status:404,body:{error:'not_found'}}
    res.writeHead(result.status,{'content-type':'application/json'}).end(JSON.stringify(result.body))
  })
  const upstreamKey = 'sk-host-side-test-key'
  const upstreamRequests: Array<{ headers:http.IncomingHttpHeaders; body:string }> = []
  const upstream = await server(async (req,res) => {
    const chunks = []
    for await (const part of req) chunks.push(part)
    upstreamRequests.push({headers:req.headers,body:Buffer.concat(chunks).toString()})
    if (hang) return
    const message = upstreamRequests.length === 1 ? { role:'assistant',tool_calls:[{type:'function',id:'1',
      function:{name:'list_files',arguments:'{}'}}] } : {role:'assistant',content:'Inspected.'}
    res.setHeader('content-type','application/json')
    if (fail) res.statusCode = 502
    res.end(JSON.stringify({choices:[{message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop'}],usage:{prompt_tokens:3,completion_tokens:2}}))
  })
  const release = vi.spyOn(LocalReadOnlySandboxProvider.prototype,'release')
  const acquire = vi.spyOn(LocalReadOnlySandboxProvider.prototype,'acquire')
  let currentBearer = bearer
  const rotate = () => {
    currentBearer = mintWorkerToken({workerId:'w',orgIds:['org'],permissions:['claim','heartbeat','complete','fail','reconcile','read'],
      exp:Math.floor(Date.now()/1000)+120},secret)
    return currentBearer
  }
  const daemon = await startCloudWorkerDaemon({apiBaseUrl:api,workerToken:async () => currentBearer,workerId:'w',workspaceRoot:root,sandboxMode:'local_readonly',
    signingSecret:'daemon-egress-signing-fixture-32-bytes',credentialStore:{getCredential:()=>upstreamKey},
    testUpstreamOverrides:{openai:upstream},provider:'openai',model:'mock',pollIntervalMs:10,leaseDurationMs:750,taskTimeoutMs:5000,
    budgetEnabled:budgetMode !== undefined})
  closes.push(daemon.stop)
  return { daemon, apiHeaders, apiCalls, budget, bearer, rotate, root, repo, job, command, upstreamKey, upstreamRequests, release, acquire }
}

describe('standalone worker daemon', () => {
  it.each(['accept','block','missing'] as const)('enforces configured budget routes over HTTP (%s)', async mode => {
    const f = await fixture(false,false,mode)
    const success = mode === 'accept'
    await vi.waitFor(async () => expect((await f.repo.getExecutionJob(f.job.id)).status).toBe(success ? 'completed' : 'failed'))
    const job: ExecutionJob = await f.repo.getExecutionJob(f.job.id)
    expect(f.upstreamRequests).toHaveLength(success ? 2 : 0)
    const calls = f.apiCalls.filter(call => call.path.includes('/' + job.id + '/'))
    expect(calls.every(call => call.traceId === job.resultSummary?.traceId)).toBe(true)
    expect(calls.map(c => c.path.split('/').at(-1)).filter(action => action !== 'heartbeat')).toEqual(
      success ? ['reserve','settle','reserve','settle','complete'] : ['reserve','fail'])
    if (success) {
      expect(f.budget.settleModelCall).toHaveBeenCalledTimes(2)
      for (const [settled] of f.budget.settleModelCall.mock.calls)
        expect(settled).toMatchObject({state:'completed',usage:{inputTokens:3,outputTokens:2}})
      const acquired = f.acquire.mock.calls.find(([options]) => options.workspacePath.includes(job.id))
      expect(acquired?.[0].env).not.toHaveProperty('DEVFLOW_RUN_TOKEN')
    } else {
      expect(job.failureCode).toBe(mode === 'block' ? 'ORG_QUOTA_BLOCKED' : 'BUDGET_BLOCKED')
      expect(f.budget.settleModelCall).not.toHaveBeenCalled()
    }
  })

  it('settles an interrupted model call while its lease is still held', async () => {
    const f = await fixture(true,false,'accept')
    await vi.waitFor(() => expect(f.upstreamRequests).toHaveLength(1))
    await f.daemon.stop()
    expect(f.budget.settleModelCall.mock.calls[0]?.[0]).toMatchObject({state:'failed'})
    const calls = f.apiCalls.filter(call => call.path.includes('/' + f.job.id + '/')).map(c => c.path.split('/').at(-1))
    expect(calls.filter(action => action !== 'heartbeat')).toEqual(['reserve','settle','fail'])
  })
  it('preserves the cost rollup entry without cloud configuration', () => {
    const stdout = execFileSync(process.execPath, ['--import','tsx',fileURLToPath(new URL('./index.ts',import.meta.url))], {
      env:{PATH:process.env.PATH},encoding:'utf8'})
    expect(JSON.parse(stdout)).toEqual({projectCost:[],memberCost:[],generatedAt:expect.any(String)})
  })
  it.each(['oversized file','oversized UTF-8 token','directory'])('rejects invalid token input before contacting the API (%s)', async scenario => {
    const root = await mkdtemp(path.join(tmpdir(),'devflow-token-'))
    closes.push(() => rm(root,{recursive:true,force:true}))
    const tokenFile = path.join(root,'worker.token')
    if (scenario === 'directory') await mkdir(tokenFile)
    else await writeFile(tokenFile, scenario === 'oversized file' ? ' '.repeat(16384) + 'x' : 'é'.repeat(4097))
    let requests = 0
    const api = await server((_req,res) => { requests++; res.end('{}') })
    const log = vi.spyOn(console,'info').mockImplementation(() => {})
    const daemon = await runCloudWorkerCli({DEVFLOW_API_BASE_URL:api, DEVFLOW_WORKER_TOKEN_FILE:tokenFile, DEVFLOW_WORKER_ID:'w',
      DEVFLOW_EGRESS_SIGNING_SECRET:'command-line-fixture-32-bytes-long', DEVFLOW_WORKSPACE_ROOT:root,
      DEVFLOW_SANDBOX_MODE:'local_readonly', DEVFLOW_MODEL:'mock'})
    try {
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith(JSON.stringify({outcome:'worker_error'})))
    } finally { await daemon.stop() }
    expect(requests).toBe(0)
  })
  it.each(['SIGINT','SIGTERM','disconnect'] as const)('stops the Node/tsx entry and observes the platform exit status on %s', async signal => {
    const root = await mkdtemp(path.join(tmpdir(),'devflow-cli-'))
    closes.push(() => rm(root,{force:true,recursive:true}))
    let pollCount = 0
    const tokenFile = path.join(root, 'worker.token')
    await writeFile(tokenFile, 'first-token\n')
    const headers = new Set<string | undefined>()
    const api = await server(async (req,res) => {
      for await (const _chunk of req) { /* drain the queue request */ }
      pollCount++
      headers.add(req.headers.authorization)
      res.setHeader('content-type','application/json')
      res.end(JSON.stringify(req.url?.endsWith('/claim') ? {job:null} : {requeuedJobIds:[],timedOutJobIds:[],processedCount:0}))
    })
    const child = spawn(process.execPath, ['--import','tsx',fileURLToPath(new URL('./daemon.ts',import.meta.url))], {
      stdio:signal === 'disconnect' ? ['ignore','ignore','ignore','ipc'] : 'ignore', env:{ PATH:process.env.PATH, DEVFLOW_API_BASE_URL:api, DEVFLOW_WORKER_TOKEN_FILE:tokenFile, DEVFLOW_POLL_INTERVAL_MS:'20',
        DEVFLOW_WORKER_ID:'fixture', DEVFLOW_EGRESS_SIGNING_SECRET:'command-line-fixture-32-bytes-long',
        DEVFLOW_SANDBOX_MODE:'local_readonly', DEVFLOW_WORKSPACE_ROOT:root, DEVFLOW_MODEL:'fixture-model' } })
    const exited = once(child,'exit')
    try {
      await vi.waitFor(() => expect(pollCount).toBeGreaterThan(0), {timeout:5000})
      expect(headers.has('Bearer first-token')).toBe(true)
      await writeFile(tokenFile, 'second-token\n')
      await vi.waitFor(() => expect(headers.has('Bearer second-token')).toBe(true))
      if (signal === 'disconnect') child.disconnect()
      else child.kill(signal)
      await vi.waitFor(() => expect(child.exitCode !== null || child.signalCode !== null).toBe(true), { timeout:5000 })
      // Windows kill() is unconditional. IPC disconnection exercises graceful shutdown there too.
      const forced = process.platform === 'win32' && signal !== 'disconnect'
      expect(await exited).toEqual(forced ? [null,signal] : [0,null])
    } finally {
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited }
    }
  })

  it('runs native and command leases through the bearer API, scoped proxy and real local sandbox', async () => {
    const f = await fixture(false)
    await vi.waitFor(async () => {
      expect((await f.repo.getExecutionJob(f.job.id)).status).toBe('completed')
      expect((await f.repo.getExecutionJob(f.command.id)).status).toBe('completed')
    })
    const completed: ExecutionJob = await f.repo.getExecutionJob(f.job.id)
    expect(completed.resultSummary).toMatchObject({provider:'openai',model:'mock',turns:2,toolCalls:1,finalMessage:'Inspected.',
      usage:{calls:2,missingCalls:0,partialCalls:0,missingCacheCalls:2,promptTokens:6,completionTokens:4,cacheHitTokens:null}})
    expect(completed.resultDigest).toBe(await digestExecutionJson(completed.resultSummary))
    expect(f.upstreamRequests).toHaveLength(2)
    for (const req of f.upstreamRequests) {
      expect(req.headers.authorization).toBe('Bearer ' + f.upstreamKey)
      expect(req.headers['x-devflow-run-token']).toBeUndefined()
      expect(req.body).not.toContain(f.upstreamKey)
      const names = JSON.parse(req.body).tools.map((entry: { function: { name: string } }) => entry.function.name)
      expect(names).toEqual(['darwin', 'linux'].includes(process.platform) ? ['list_files', 'read_file'] : ['list_files'])
    }
    expect(f.apiHeaders.every(h => h.authorization === 'Bearer ' + f.bearer)).toBe(true)
    expect(await readdir(f.root)).toEqual([])
    const rotated = f.rotate()
    await vi.waitFor(() => expect(f.apiHeaders.some(h => h.authorization === 'Bearer ' + rotated)).toBe(true))
    expect(JSON.stringify(f.acquire.mock.calls)).not.toContain(f.bearer)
    expect(JSON.stringify(f.acquire.mock.calls)).not.toContain(f.upstreamKey)
    await Promise.all([f.daemon.stop(), f.daemon.stop()])
    expect(f.release).toHaveBeenCalledTimes(2)
    await expect(fetch(f.daemon.proxyUrl)).rejects.toThrow()
    const calls = f.apiHeaders.length
    await delay(45)
    expect(f.apiHeaders).toHaveLength(calls)
  })

  it('aborts an active upstream request, releases its sandbox, requeues the lease and removes heartbeat timers', async () => {
    const intervals = vi.spyOn(global,'setInterval'), clears = vi.spyOn(global,'clearInterval')
    const f = await fixture(true)
    await vi.waitFor(() => expect(f.upstreamRequests).toHaveLength(1))
    const sibling = path.join(f.root, 'other-attempt')
    await mkdir(sibling)
    await writeFile(path.join(sibling,'marker'),'preserve')
    await symlink(sibling,path.join(f.root,f.job.id+'-1','workspace','outside'),'dir')
    await f.daemon.stop()
    expect(await readdir(f.root)).toEqual(['other-attempt'])
    expect(await readdir(sibling)).toEqual(['marker'])
    expect(await f.repo.getExecutionJob(f.job.id)).toMatchObject({status:'queued',failureCode:'WORKER_STOPPED',leaseOwner:null})
    expect(f.release.mock.calls.length).toBe(f.acquire.mock.calls.length)
    const heartbeats = intervals.mock.calls.flatMap((args,i) => args[1] === 250 ? [intervals.mock.results[i]!.value] : [])
    expect(heartbeats.length).toBeGreaterThan(0)
    for (const timer of heartbeats) expect(clears).toHaveBeenCalledWith(timer)
    await expect(fetch(f.daemon.proxyUrl)).rejects.toThrow()
  })

  it('cleans up failed attempts before settlement', async () => {
    const f = await fixture(false,true)
    await vi.waitFor(async () => {
      expect((await f.repo.getExecutionJob(f.job.id)).status).toBe('failed')
      expect((await f.repo.getExecutionJob(f.command.id)).status).toBe('completed')
    })
    expect(await readdir(f.root)).toEqual([])
  })
})
