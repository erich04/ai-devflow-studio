// @vitest-environment node
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSessionCookie } from '../auth/session-cookie'
import { mintWorkerToken } from '../auth/worker-auth'
import { MAX_JSON_BODY_BYTES } from '../http-json-body'
import { createSeedTeamRepository } from '../repositories/team-repository'
import { SeedExecutionJobRepository } from '../repositories/seed-execution-job-repository'
import * as apiRoutes from '../server-request'
import { splitSqlStatements } from '../db/migrate'
import type { TeamDbRepositoryClient } from '../db/client'
import { TenantEventBus } from './event-stream-routes'
import { cloudIngressSecrets, createCloudIngressHandler, drainCloudIngress, PostgresGitHubDeliveryStore,
  resolveGitHubWebhookRoute, webhookAssignments, type GitHubWebhookOptions } from './github-webhook-routes'

const secret = 'fixture-webhook-key'
const assignment = { orgId: 'org-a', projectId: 'p', actorId: 'service-user' }
const payload = { repository:{full_name:'Team/Repo'},installation:{id:42}, issue:{title:'Issue',body:'Issue text'},
  pull_request:{title:'PR',body:'PR text'},comment:{body:'Comment'}, orgId:'untrusted' }
const raw = Buffer.from(JSON.stringify(payload, null, 2) + '\n')
function request(event: string, body = raw) {
  return { method:'POST', pathname:'/api/webhooks/github', rawBody:body, headers:{
    'X-Hub-Signature-256':'sha256=' + createHmac('sha256',secret).update(body).digest('hex'),
    'X-GitHub-Event':event,'X-GitHub-Delivery':'delivery-one' } }
}
function fixture(results: unknown[][] = [[{}],[{}],[],[],[]]) {
  const calls: {sql:string;params:unknown[]}[] = []
  const query = async <T>(sql:string,params:unknown[]=[]) => {
    calls.push({sql,params})
    if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/.test(sql)) return []
    const result = results.shift()
    if (!result) throw new Error('Database unavailable')
    return result as T[]
  }
  const db: TeamDbRepositoryClient = {query,checkout:async()=>({query,release:()=>{}}),close:async()=>{}}
  const options: GitHubWebhookOptions = { signingSecret:secret, bus:new TenantEventBus(), deliveries:new PostgresGitHubDeliveryStore(db),
    resolveAssignment: vi.fn(async (repo,id) => repo === 'team/repo' && id === '42' ? assignment : null) }
  const accept = vi.spyOn(options.deliveries,'accept')
  const event = vi.fn(), other = vi.fn()
  options.bus.subscribe('org-a',event,{projectId:'p'})
  options.bus.subscribe('org-b',other)
  return { options, calls, accept, event, other }
}

describe('signed GitHub ingress', () => {
  it.each([['issues','Issue','Issue text'],['issue_comment','Issue','Comment'],['pull_request','PR','PR text']])(
    'creates and audits %s in one tenant transaction, then publishes the committed request', async (kind,title,body) => {
      const {options,calls,accept,event,other} = fixture()
      const result = await resolveGitHubWebhookRoute(request(kind!),options)
      expect(result?.status).toBe(201)
      expect(accept).toHaveBeenCalledWith(expect.objectContaining({ ...assignment, repository:'team/repo',installationId:'42',
        workRequest:expect.objectContaining({title,request:body,source:'github_webhook'}),payloadSha256:createHash('sha256').update(raw).digest('hex') }))
      const insert = calls.find(c => c.sql.includes('INSERT INTO work_requests'))!
      expect(insert.params.slice(1)).toEqual(['org-a','p',title,body,'service-user','github_webhook'])
      const audit = calls.find(c => c.sql.includes('INSERT INTO security_audit_events'))!
      expect(audit.params.slice(1,5)).toEqual(['org-a','service-user','p','delivery-one'])
      expect(calls.at(-1)?.sql).toBe('COMMIT')
      expect(calls.find(c => c.sql.includes('FROM project_members'))?.sql).toContain('FOR SHARE OF pm')
      expect(event).toHaveBeenCalledWith(expect.objectContaining({type:'work_request.created',orgId:'org-a',projectId:'p',
        payload:{workRequestId:insert.params[0],source:'github_webhook'}}))
      expect(other).not.toHaveBeenCalled()
    })
  it('verifies exact bytes before parsing, mapping or answering pings', async () => {
    const { options, accept } = fixture()
    const ping = request('ping', Buffer.from('{}'))
    expect(await resolveGitHubWebhookRoute(ping,options)).toEqual({status:200,body:{ok:true,event:'ping'}})
    for (const signature of ['', 'sha256=xyz', 'sha1=abcd', 'sha256=' + '0'.repeat(64)]) {
      expect(await resolveGitHubWebhookRoute({...ping,headers:{...ping.headers,'X-Hub-Signature-256':signature}},options)).toMatchObject({status:401})
    }
    expect(await resolveGitHubWebhookRoute({...ping,headers:{}},options)).toMatchObject({status:401})
    expect(await resolveGitHubWebhookRoute({...ping,rawBody:Buffer.from('{} ')},options)).toMatchObject({status:401})
    expect(await resolveGitHubWebhookRoute(ping,{...options,signingSecret:''})).toMatchObject({status:401})
    expect(await resolveGitHubWebhookRoute(request('issues',Buffer.from('{')),options)).toMatchObject({status:400})
    expect(await resolveGitHubWebhookRoute({...ping,headers:{...ping.headers,'X-GitHub-Delivery':''}},options)).toMatchObject({status:400})
    expect(await resolveGitHubWebhookRoute(request('push'),options)).toMatchObject({status:400})
    expect(options.resolveAssignment).not.toHaveBeenCalled()
    expect(accept).not.toHaveBeenCalled()
  })
  it('rejects unknown assignments and refuses a revoked service account', async () => {
    const { options,accept,calls,event } = fixture([[]])
    for (const diff of [{installation:{id:41}},{repository:{full_name:'another/repo'}}]) {
      const r = request('issues',Buffer.from(JSON.stringify({...payload,...diff})))
      expect(await resolveGitHubWebhookRoute(r,options)).toMatchObject({status:403})
    }
    expect(accept).not.toHaveBeenCalled()
    expect(await resolveGitHubWebhookRoute(request('issues'),options)).toMatchObject({status:403})
    expect(calls.some(c => c.sql.includes('INSERT INTO'))).toBe(false)
    expect(event).not.toHaveBeenCalled()
  })
  it('deduplicates by the global key and discloses no request from another organization', async () => {
    for (const same of [true,false]) {
      const {options,calls,event} = fixture([[{}],[],same ? [{}] : []])
      const result = await resolveGitHubWebhookRoute(request('issue_comment'),options)
      expect(result).toEqual(same ? {status:200,body:{ok:true,deduplicated:true}} : {status:403,body:{error:'forbidden'}})
      expect(calls.find(c => c.sql.startsWith('INSERT INTO github_webhook_deliveries'))?.sql).toContain('ON CONFLICT (delivery_id) DO NOTHING')
      expect(calls.find(c => c.sql.startsWith('SELECT 1 FROM github_webhook_deliveries'))?.params.slice(0,3)).toEqual(['delivery-one','org-a','p'])
      expect(calls.some(c => c.sql.includes('INSERT INTO work_requests'))).toBe(false)
      expect(event).not.toHaveBeenCalled()
    }
  })
  it('redacts an entire PEM before limiting either work request field', async () => {
    const { options, accept } = fixture()
    const pem = '-----BEGIN PRIVATE KEY-----\n' + 'private-fixture-material'.repeat(12) + '\n-----END PRIVATE KEY-----'
    const issue = {title:'t'.repeat(145) + ' ' + pem, body:'r'.repeat(7945) + ' ' + pem}
    expect(await resolveGitHubWebhookRoute(request('issues',Buffer.from(JSON.stringify({...payload,issue}))),options)).toMatchObject({status:201})
    expect(accept.mock.calls[0]?.[0].workRequest).toMatchObject({
      title: 't'.repeat(145) + ' [REDACTED:private_key]', request: 'r'.repeat(7945) + ' [REDACTED:private_key]',
    })
  })
  it('pins the name and installation to the immutable repository ID across renames and name reuse', async () => {
    const {options,accept} = fixture()
    options.resolveAssignment = webhookAssignments(JSON.stringify([
      {...assignment, repository:'Team/Repo',repositoryId:'123',installationId:'42'},
      {...assignment, orgId:'org-b',repository:'Team/Renamed',installationId:'42'},
    ]))
    async function deliver(repository: object) {
      return resolveGitHubWebhookRoute(request('issues', Buffer.from(JSON.stringify({...payload, repository}))),options)
    }
    for (const repository of [{full_name:'Team/Repo',id:124},{full_name:'Team/Repo'},{full_name:'Team/Renamed',id:123}])
      expect(await deliver(repository)).toMatchObject({status:403})
    expect(await deliver({full_name:'Team/Repo',id:1.5})).toMatchObject({status:400})
    expect(accept).not.toHaveBeenCalled()
    expect(await deliver({full_name:'Team/Repo',id:123})).toMatchObject({status:201})
    expect(accept.mock.calls[0]?.[0]).toMatchObject({...assignment,repositoryId:'123'})
  })
  it('rolls back the work request and delivery on audit failure and suppresses SSE', async () => {
    const { options, event, calls } = fixture([[{}],[{}],[],[]])
    await expect(resolveGitHubWebhookRoute(request('issues'),options)).rejects.toThrow('Database unavailable')
    expect(calls.at(-1)?.sql).toBe('ROLLBACK')
    expect(event).not.toHaveBeenCalled()
  })
  it('splits and enforces the composite foreign keys, FORCE RLS and both tenant predicates', async () => {
    const sql = await readFile(new URL('../db/migrations/0035_ingress_webhooks.sql',import.meta.url),'utf8')
    const parts = splitSqlStatements(sql)
    expect(parts).toHaveLength(6)
    expect(parts[1]).toContain('project_id text NOT NULL')
    expect(parts[1]).toContain('REFERENCES work_requests(id, organization_id, project_id)')
    expect(parts[3]).toContain('ENABLE ROW LEVEL SECURITY')
    expect(parts[4]).toContain('FORCE ROW LEVEL SECURITY')
    expect(parts[5]?.match(/organization_id = NULLIF\(current_setting\('app.tenant_id', true\), ''\)/g)).toHaveLength(2)
  })
})

const cleanups: Array<() => Promise<void>> = []
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close()
  vi.restoreAllMocks()
})

async function ingress(checkReadiness: () => Promise<void> = async () => {}, now: () => Date = () => new Date(0)) {
  const team = createSeedTeamRepository()
  const jobs = new SeedExecutionJobRepository({projectExists: () => true, now})
  const session = (await team.resolveBrowserSession('acct-demo-u-yu'))!
  const projectId = session.projectMemberships[0]!.projectId
  const sessionSecret = randomBytes(32).toString('hex'), workerSigningSecret = randomBytes(32).toString('hex')
  const cookie = createSessionCookie({authAccountId: 'acct-demo-u-yu', organizationId:session.organizationId},sessionSecret).split(';')[0]!
  const origin = 'https://web.example'
  const bus = new TenantEventBus(), streams = new AbortController()
  const server = http.createServer(createCloudIngressHandler({...fixture().options, bus, team, jobs, sessionSecret,
    workerSigningSecret, webOrigin:origin, shutdown:streams.signal, checkReadiness}))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanups.push(async () => {
    if (!server.listening) return
    const closed = once(server, 'close')
    server.close()
    streams.abort()
    server.closeAllConnections()
    await closed
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected TCP server')
  return {url:'http://127.0.0.1:' + address.port, server, streams, team, jobs, bus, workerSigningSecret, origin,
    orgId:session.organizationId, projectId, cookie}
}

describe('cloud HTTP ingress', () => {
  it('requires three independent strong secrets at startup', () => {
    const env = Object.fromEntries(['DEVFLOW_SESSION_SECRET','DEVFLOW_WORKER_SIGNING_SECRET','DEVFLOW_AGENT_CREDENTIAL_KEY']
      .map(key => [key,randomBytes(32).toString('base64url')]))
    expect(cloudIngressSecrets(env)).toEqual({sessionSecret:env.DEVFLOW_SESSION_SECRET,workerSigningSecret:env.DEVFLOW_WORKER_SIGNING_SECRET})
    for (const key of Object.keys(env)) {
      for (const invalid of [undefined,' '.repeat(48),'a'.repeat(48),'a'.repeat(48)+'1234567','abcdEF12'.repeat(8),
        'replace-this-with-a-long-cloud-secret','devflow-dev-session-secret-123456789','devflow-agent-credential-dev-key'])
        expect(() => cloudIngressSecrets({...env,[key]:invalid})).toThrow(key)
    }
    expect(() => cloudIngressSecrets({...env,DEVFLOW_AGENT_CREDENTIAL_KEY:env.DEVFLOW_SESSION_SECRET})).toThrow('independent')
  })

  it('normalizes JSON media types and enforces cookie CSRF checks before dispatching fallback mutations', async () => {
    const f = await ingress()
    const headers = {cookie:f.cookie,origin:f.origin,'content-type':'Application/JSON ; charset=utf-8'}
    const body = JSON.stringify({projectId:f.projectId,orgId:f.orgId,idempotencyKey:'one',sandboxMode:'docker',executorKind:'native',payload:{}})
    const job = await fetch(f.url+'/api/worker/jobs',{method:'POST',headers,body})
    expect(job.status).toBe(201)
    await job.json()
    const route = f.url+'/api/team/projects/'+f.projectId+'/work-requests'
    const work = {projectId:f.projectId,title:'fixture',request:'fixture request',idempotencyKey:'fixture',expiresAt:null}
    const dispatch = vi.spyOn(apiRoutes,'resolveApiRouteRequest')
    for (const method of ['POST','PUT','PATCH','DELETE']) {
      for (const rejected of [{...headers,origin:'https://untrusted.example'},{...headers,'sec-fetch-site':'cross-site'},
        {...headers,'content-type':'text/plain'},{cookie:f.cookie,'content-type':'application/json','sec-fetch-site':'same-site'}]) {
        const response = await fetch(route,{method,headers:rejected,body:JSON.stringify(work)})
        expect(response.status).toBe(403)
        expect(await response.json()).toMatchObject({error:'forbidden'})
      }
    }
    expect(dispatch).not.toHaveBeenCalled()
    const accepted = await fetch(route,{method:'POST',headers,body:JSON.stringify(work)})
    expect(accepted.status).toBe(201)
    expect(dispatch).toHaveBeenCalledOnce()
    await accepted.json()
  })

  it('terminates unmatched worker routes at the cloud router', async () => {
    const f = await ingress()
    const delegated = vi.spyOn(apiRoutes,'resolveApiRouteRequest')
    for (const cookie of [f.cookie,'']) {
      const res = await fetch(f.url+'/api/worker/jobs/unknown',{method:'POST',headers:{cookie,'content-type':'application/json'},body:'{}'})
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({error:'not_found'})
    }
    expect(delegated).not.toHaveBeenCalled()
  })

  it('allows cookie logout and pairing-code deletion without a media type only for an empty, same-origin request', async () => {
    const f = await ingress()
    const headers = { cookie: f.cookie, origin: f.origin }
    const pairing = f.url + '/api/team/projects/' + f.projectId + '/pairing-codes'
    const created = await fetch(pairing, { method:'POST', headers:{...headers, 'content-type':'application/json'}, body:'{}' })
    expect(created.status).toBe(201)
    const { id } = await created.json()
    const logout = f.url + '/api/auth/logout', revoke = pairing + '/' + id
    const dispatch = vi.spyOn(apiRoutes, 'resolveApiRouteRequest')
    for (const [url, method] of [[logout, 'POST'], [revoke, 'DELETE']] as const) {
      for (const denied of [{...headers, origin:'https://foreign.example'}, {...headers, 'sec-fetch-site':'cross-site'},
        {...headers, 'content-type':'text/plain'}, {...headers, 'content-type':''}]) {
        const res = await fetch(url, {method, headers:denied})
        expect(res.status).toBe(403)
      }
      // No Content-Length or Content-Type. Even a single whitespace byte is a body.
      const req = http.request(url, {method, headers:{...headers, 'transfer-encoding':'chunked'}})
      const received = once(req, 'response')
      req.write(' ')
      req.end()
      const [res] = await received as [http.IncomingMessage]
      expect(res.statusCode).toBe(403)
      res.resume()
    }
    expect((await fetch(pairing, {method:'POST', headers})).status).toBe(403)
    expect(dispatch).not.toHaveBeenCalled()
    const deleted = await fetch(revoke, {method:'DELETE', headers})
    expect(deleted.status).toBe(200)
    expect(await deleted.json()).toEqual({revoked:true})
    const loggedOut = await fetch(logout, {method:'POST', headers})
    expect(loggedOut.status).toBe(204)
    expect(loggedOut.headers.get('set-cookie')).toContain('Max-Age=0')
  })

  it.each(['/api/webhooks/github','/api/team/projects/p/work-requests'])('rejects oversized declarations on %s before receiving body bytes', async path => {
    const f = await ingress()
    const req = http.request(f.url+path,{method:'POST',headers:{'content-length':MAX_JSON_BODY_BYTES+1}})
    try {
      const received = once(req,'response',{signal:AbortSignal.timeout(2000)})
      req.flushHeaders()
      const [res] = await received as [http.IncomingMessage]
      expect(res.statusCode).toBe(413)
      expect(res.headers.connection).toBe('close')
      const parts = []
      for await (const part of res) parts.push(part)
      expect(JSON.parse(Buffer.concat(parts).toString())).toEqual({error:'payload_too_large'})
    } finally { req.destroy() }
  })

  it.each(['normal', 'concurrent claim', 'lookup failure', 'publish failure'])(
    'returns the committed reconcile report and publishes current lease epochs (%s)', async scenario => {
    const f = await ingress()
    const enqueue = async (orgId: string, projectId: string, maxAttempts: number) => {
      const {job} = await f.jobs.enqueueExecutionJob({orgId,projectId,maxAttempts,idempotencyKey:projectId,
        sandboxMode:'docker',executorKind:'native',payload:{}})
      await f.jobs.claimNextExecutionJob('worker',1,{orgId,projectId})
      return job.id
    }
    const retry = await enqueue(f.orgId,'retry',2), timeout = await enqueue(f.orgId,'timeout',1)
    await enqueue('other','foreign',1)
    const events = vi.fn(), foreign = vi.fn()
    f.bus.subscribe(f.orgId,() => { throw new Error('socket closed') })
    f.bus.subscribe(f.orgId,events)
    f.bus.subscribe('other',foreign)
    if (scenario === 'concurrent claim') {
      const getJob = f.jobs.getExecutionJob.bind(f.jobs)
      vi.spyOn(f.jobs, 'getExecutionJob').mockImplementationOnce(async id => {
        await f.jobs.claimNextExecutionJob('other-worker',1000,{orgId:f.orgId,projectId:'retry'})
        return getJob(id)
      })
    }
    if (scenario === 'lookup failure') vi.spyOn(f.jobs, 'getExecutionJob').mockRejectedValueOnce(new Error('transient lookup failure'))
    if (scenario === 'publish failure') vi.spyOn(f.bus, 'publish').mockImplementationOnce(() => { throw new Error('fanout unavailable') })
    const token = mintWorkerToken({workerId:'worker',orgIds:[f.orgId],permissions:['reconcile'],exp:Math.floor(Date.now()/1000)+60},f.workerSigningSecret)
    const res = await fetch(f.url+'/api/worker/jobs/reconcile',{method:'POST',headers:{authorization:'Bearer '+token},body:'{}'})
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({processedCount:2,requeuedJobIds:[retry],timedOutJobIds:[timeout]})
    const expected = [
      {type:'execution_job.updated',orgId:f.orgId,projectId:'retry',payload:{id:retry,status:'queued',leaseEpoch:1}},
      {type:'execution_job.updated',orgId:f.orgId,projectId:'timeout',payload:{id:timeout,status:'failed_timeout',leaseEpoch:1}},
    ]
    expect(events.mock.calls.map(([event]) => event)).toMatchObject(scenario === 'normal' ? expected : expected.slice(1))
    if (scenario === 'concurrent claim') expect(await f.jobs.getExecutionJob(retry)).toMatchObject({status:'leased', leaseEpoch:2})
    expect(foreign).not.toHaveBeenCalled()
  })

  it('ends SSE immediately and lets active HTTP requests complete during the grace period', async () => {
    const slow = gate(), started = gate()
    const f = await ingress(() => { started.resolve(); return slow.promise })
    const force = vi.spyOn(f.server,'closeAllConnections')
    const sse = await fetch(f.url+'/api/events/stream',{headers:{cookie:f.cookie},signal:AbortSignal.timeout(2500)})
    expect(sse.headers.get('content-type')).toContain('text/event-stream')
    const ready = fetch(f.url+'/ready',{headers:{connection:'close'}})
    await started.promise
    const drained = drainCloudIngress(f.server,f.streams,1500)
    try {
      await sse.text()
      expect(force).not.toHaveBeenCalled()
    } finally { slow.resolve() }
    expect(await (await ready).json()).toEqual({status:'ready', service:'@ai-devflow/api'})
    await drained
    expect(force).not.toHaveBeenCalled()
  })

  it('force-closes a stalled request only after the shutdown grace period', async () => {
    const slow = gate(), started = gate()
    const f = await ingress(() => { started.resolve(); return slow.promise })
    const force = vi.spyOn(f.server,'closeAllConnections')
    const ready = expect(fetch(f.url+'/ready')).rejects.toThrow()
    await started.promise
    try {
      const drained = drainCloudIngress(f.server,f.streams,40)
      expect(force).not.toHaveBeenCalled()
      await drained
      expect(force).toHaveBeenCalledOnce()
      await ready
    } finally { slow.resolve() }
  })

  it('returns service metadata on /ready (200 and 503) and wires worker budget + live authz + x-devflow-trace-id', async () => {
    const failFixture = await ingress(async () => { throw new Error('db down') })
    const unready = await fetch(failFixture.url + '/ready')
    expect(unready.status).toBe(503)
    expect(await unready.json()).toEqual({ status: 'unavailable', service: '@ai-devflow/api' })

    const f = await ingress(async () => {}, () => new Date())
    const owner = (await f.team.resolveBrowserSession('acct-demo-u-erich'))!
    await f.team.saveRuntimeBudgetPolicy({
      projectId: f.projectId,
      enabled: true,
      monthlyLimitUsd: 1000,
      warningThresholdUsd: 800,
      currency: 'USD',
      updatedAt: new Date().toISOString(),
    }, owner)
    const readyRes = await fetch(f.url + '/ready')
    expect(readyRes.status).toBe(200)
    expect(await readyRes.json()).toEqual({ status: 'ready', service: '@ai-devflow/api' })

    const enqueue = await fetch(f.url + '/api/worker/jobs', {
      method: 'POST',
      headers: {
        cookie: f.cookie,
        origin: f.origin,
        'content-type': 'application/json',
        'x-devflow-trace-id': 'trace-cloud-enqueue-1',
      },
      body: JSON.stringify({
        orgId: f.orgId,
        projectId: f.projectId,
        idempotencyKey: 'cloud-budget-job-1',
        executorKind: 'native',
        sandboxMode: 'docker',
        payload: { prompt: 'cloud-budget' },
      }),
    })
    expect(enqueue.status).toBe(201)
    expect(enqueue.headers.get('x-devflow-trace-id')).toBe('trace-cloud-enqueue-1')
    const { job } = await enqueue.json() as { job: { id: string } }

    const token = mintWorkerToken({
      workerId: 'worker-cloud-1',
      orgIds: [f.orgId],
      permissions: ['claim', 'heartbeat', 'complete', 'fail', 'reconcile', 'read'],
      exp: Math.floor(Date.now() / 1000) + 60,
    }, f.workerSigningSecret)

    const claim = await fetch(f.url + '/api/worker/jobs/claim', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'x-devflow-trace-id': 'trace-cloud-claim-1',
      },
      body: JSON.stringify({ leaseDurationMs: 30_000 }),
    })
    expect(claim.status).toBe(200)
    expect(claim.headers.get('x-devflow-trace-id')).toBe('trace-cloud-claim-1')
    const { job: leased } = await claim.json() as { job: { id: string; leaseEpoch: number } }
    expect(leased.id).toBe(job.id)

    const quote = {
      id: 'turn-cloud-1',
      projectId: 'spoof',
      model: 'deepseek-flash',
      providerId: 'deepseek',
      inputTokens: 500,
      maxOutputTokens: 100,
      billingProvider: 'deepseek',
    }
    const reserve = await fetch(`${f.url}/api/worker/jobs/${job.id}/budget/reserve`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'x-devflow-trace-id': 'trace-cloud-reserve-1',
      },
      body: JSON.stringify({ leaseEpoch: leased.leaseEpoch, quote }),
    })
    expect(reserve.status).toBe(200)
    expect(reserve.headers.get('x-devflow-trace-id')).toBe('trace-cloud-reserve-1')
    expect(await reserve.json()).toMatchObject({ accepted: true, traceId: 'trace-cloud-reserve-1' })

    // Live revocation blocks new reserve while still permitting settle of the already-reserved call.
    vi.spyOn(f.team.security, 'activeMember').mockResolvedValueOnce(null)
    const revokedReserve = await fetch(`${f.url}/api/worker/jobs/${job.id}/budget/reserve`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'x-devflow-trace-id': 'trace-cloud-revoked-1',
      },
      body: JSON.stringify({ leaseEpoch: leased.leaseEpoch, quote: { ...quote, id: 'turn-cloud-2' } }),
    })
    expect(revokedReserve.status).toBe(403)
    expect(revokedReserve.headers.get('x-devflow-trace-id')).toBe('trace-cloud-revoked-1')

    const settle = await fetch(`${f.url}/api/worker/jobs/${job.id}/budget/settle`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'x-devflow-trace-id': 'trace-cloud-settle-1',
      },
      body: JSON.stringify({
        leaseEpoch: leased.leaseEpoch,
        settlement: {
          id: quote.id,
          projectId: 'spoof',
          state: 'completed',
          usage: { inputTokens: 100, outputTokens: 25, cacheReadTokens: 0, cacheMissTokens: 100, cacheStatus: 'complete' },
        },
      }),
    })
    expect(settle.status).toBe(200)
    expect(settle.headers.get('x-devflow-trace-id')).toBe('trace-cloud-settle-1')
    expect(await settle.json()).toEqual({ ok: true, traceId: 'trace-cloud-settle-1' })
  })
})

it('shares pairing admission with the main API and preserves health and trace under throttling', async () => {
  const f = await ingress()
  const post = (n: number) => fetch(f.url + '/api/desktop/pairing/exchange', {
    method: 'POST', body: '{}',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.' + n, 'x-devflow-trace-id': 'pairing-' + n },
  })
  for (let n = 0; n < 10; n++) expect((await post(n)).status).not.toBe(429)
  const blocked = await post(10)
  expect(blocked.status).toBe(429)
  expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0)
  expect(blocked.headers.get('x-devflow-trace-id')).toBe('pairing-10')
  expect((await fetch(f.url + '/health')).ok).toBe(true)
})
