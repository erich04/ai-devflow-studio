// @vitest-environment node
import http from 'node:http'
import { once } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSeedTeamRepository } from '../repositories/team-repository'
import type { RequestPrincipal } from '../auth/request-auth'
import { TenantEventBus, handleEventStreamRequest } from './event-stream-routes'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); vi.restoreAllMocks() })
async function fixture(bus = new TenantEventBus(3)) {
  const team = createSeedTeamRepository()
  const session = (await team.resolveBrowserSession('acct-demo-u-yu'))!
  const principal: RequestPrincipal = { session, authentication: { kind: 'session_cookie', tokenRecordId: null } }
  const resolvePrincipal = vi.fn<() => Promise<RequestPrincipal | null>>(async () => principal)
  let backpressure = 0
  const server = http.createServer((req, res) => {
    const write = res.write.bind(res)
    res.write = (chunk: string) => {
      const ok = write(chunk)
      if (!ok) backpressure++
      return ok
    }
    void handleEventStreamRequest(req, res, { principal: req.headers.authorization ? principal : null,
      resolvePrincipal, repository: team.security, bus, keepaliveMs: 15 }).catch(() => res.destroy())
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('TCP required')
  return { url: 'http://127.0.0.1:' + address.port + '/api/events/stream', bus, session, team, resolvePrincipal,
    get backpressure() { return backpressure } }
}

describe('tenant event streams', () => {
  it('isolates a throwing listener and enforces both subscriber caps; evicted cursors cannot replay a replacement channel', () => {
    const bus = new TenantEventBus(2,{maxSubscribersPerOrg:2,maxSubscribers:3,maxIdleOrgs:1})
    const bad = vi.fn(() => { throw new Error('disconnected') }), good = vi.fn()
    const send = (orgId: string) => bus.publish({orgId,type:'security_audit.recorded',payload:1})
    bus.subscribe('a',bad)
    const stop = bus.subscribe('a',good)
    expect(() => bus.subscribe('a',vi.fn())).toThrow('subscriber limit')
    const stopB = bus.subscribe('b',vi.fn())
    expect(() => bus.subscribe('c',vi.fn())).toThrow('subscriber limit')
    const cursor = send('a')
    send('a')
    expect(bad).toHaveBeenCalledOnce()
    expect(good).toHaveBeenCalledTimes(2)
    stop(); stopB()
    send('b'); send('a'); send('a')
    bus.subscribe('a',good,cursor)
    expect(good).toHaveBeenCalledTimes(2)
  })

  it('responds with HTTP 429 before opening a second subscription', async () => {
    const f = await fixture(new TenantEventBus(2,{maxSubscribersPerOrg:1}))
    const headers = {authorization:'fixture'}
    const controller = new AbortController()
    try {
      expect((await fetch(f.url,{headers,signal:controller.signal})).status).toBe(200)
      const second = await fetch(f.url,{headers})
      expect(second.status).toBe(429)
      expect(await second.json()).toEqual({error:'subscriber_limit'})
    } finally { controller.abort() }
  })

  it.each(['session revoked','project removed','org archived'])('ends an open stream after %s', async reason => {
    const f = await fixture()
    const projectId = f.session.projectMemberships[0]!.projectId
    const r = await fetch(f.url+'?projectId='+projectId,{headers:{authorization:'fixture'},signal:AbortSignal.timeout(2500)})
    expect(r.status).toBe(200)
    if (reason === 'session revoked') f.resolvePrincipal.mockResolvedValue(null)
    else vi.spyOn(f.team.security,'activeMember').mockResolvedValue(reason === 'project removed'
      ? {...f.session,projectMemberships:[]} : {...f.session,organizationStatus:'archived'})
    await r.text()
    expect(f.resolvePrincipal).toHaveBeenCalled()
  })

  it('recomputes project visibility on an organization-wide stream', async () => {
    const f = await fixture()
    const controller = new AbortController()
    const r = await fetch(f.url,{headers:{authorization:'fixture'},signal:controller.signal})
    const projectId = f.session.projectMemberships[0]!.projectId
    const changed = vi.spyOn(f.team.security,'activeMember').mockResolvedValue({...f.session,projectMemberships:[]})
    try {
      const reader = r.body!.getReader()
      await vi.waitFor(() => expect(changed).toHaveBeenCalled())
      f.bus.publish({orgId:f.session.organizationId,projectId,type:'execution_job.updated',payload:'revoked-project'})
      const read = async () => Buffer.from((await reader.read()).value!).toString()
      expect(await read() + await read()).not.toContain('revoked-project')
    } finally { controller.abort() }
  })

  it('resumes ordered replay after real socket backpressure', async () => {
    const f = await fixture()
    const projectId = f.session.projectMemberships[0]!.projectId
    const publish = (payload: string) => f.bus.publish({orgId:f.session.organizationId,projectId,type:'execution_job.updated',payload})
    const cursor = publish('first')
    const large = publish('x'.repeat(256*1024)), tail = publish('tail')
    const controller = new AbortController()
    try {
      const r = await fetch(f.url,{headers:{authorization:'fixture','last-event-id':cursor},
        signal:AbortSignal.any([controller.signal,AbortSignal.timeout(3000)])})
      const reader = r.body!.getReader()
      let data = ''
      while (!data.includes('data: "tail"')) {
        const {value,done} = await reader.read()
        if (done) break
        data += Buffer.from(value).toString()
      }
      expect(f.backpressure).toBeGreaterThan(0)
      expect(data.indexOf(large)).toBeGreaterThanOrEqual(0)
      expect(data.indexOf(tail)).toBeGreaterThan(data.indexOf(large))
      expect(data).toContain('data: "tail"')
    } finally { controller.abort() }
  })
  it('isolates live and bounded replay by org, cursor and project, and detaches subscribers', () => {
    const bus = new TenantEventBus(2)
    const publish = (orgId: string, projectId: string, payload: number) => bus.publish({ orgId, projectId, type: 'execution_job.updated', payload })
    const early = publish('a','p',0)
    const foreign = publish('b','p',1)
    publish('a','p',2)
    publish('a','q',3)
    publish('a','p',4)
    const a = vi.fn(), b = vi.fn(), crossed = vi.fn()
    const stop = bus.subscribe('a', a, { lastEventId: early, projectId: 'p' })
    bus.subscribe('a', crossed, foreign)
    bus.subscribe('b', b, foreign)
    expect(a.mock.calls.map(([event]) => event.payload)).toEqual([4])
    expect(crossed).not.toHaveBeenCalled()
    publish('b','p',5)
    publish('a','q',6)
    publish('a','p',7)
    stop(); stop()
    publish('a','p',8)
    expect(a.mock.calls.map(([event]) => event.payload)).toEqual([4,7])
    expect(b.mock.calls.map(([event]) => event.payload)).toEqual([5])
  })

  it('denies anonymous, cross-organization and stale memberships before writing SSE headers', async () => {
    const { url, team } = await fixture()
    for (const [path, auth, status] of [['',false,401],['?orgId=foreign',true,403],['?projectId=unknown',true,403]] as const) {
      const r = await fetch(url + path, { headers: auth ? { authorization: 'fixture' } : {} })
      expect(r.status).toBe(status)
      expect(r.headers.get('content-type')).toBe('application/json')
      await r.text()
    }
    vi.spyOn(team.security, 'activeMember').mockResolvedValue(null)
    expect((await fetch(url, { headers: { authorization: 'fixture' } })).status).toBe(403)
  })

  it.each([true, false])('streams scoped replay, frames, keepalives and tears down on socket close (project filter %s)', async explicit => {
    const { url, bus, session } = await fixture()
    const orgId = session.organizationId
    const projectId = session.projectMemberships[0]!.projectId
    const first = bus.publish({orgId, projectId, type:'work_request.created',payload:0})
    bus.publish({orgId,projectId:'unassigned',type:'work_request.created',payload:'private'})
    bus.publish({orgId:'foreign',projectId,type:'work_request.created',payload:'private'})
    const id = bus.publish({orgId,projectId,type:'work_request.created',payload:{ text:'line\nbreak' }})
    const original = bus.subscribe.bind(bus)
    const detached = vi.fn()
    vi.spyOn(bus, 'subscribe').mockImplementation((...args) => {
      const stop = original(...args)
      return () => { stop(); detached() }
    })
    const clear = vi.spyOn(global, 'clearInterval')
    const controller = new AbortController()
    const res = await fetch(url + (explicit ? '?projectId=' + projectId : ''), {
      headers:{ authorization:'fixture','last-event-id':first },signal:controller.signal })
    try {
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('text/event-stream')
      expect(res.headers.get('cache-control')).toBe('no-cache, no-transform')
      expect(res.headers.get('connection')).toBe('keep-alive')
      expect(res.headers.get('x-accel-buffering')).toBe('no')
      bus.publish({orgId,projectId,type:'execution_job.updated',payload:1})
      const reader = res.body!.getReader()
      let received = ''
      while (!received.includes(': keepalive\n\n') || !received.includes('event: execution_job.updated'))
        received += Buffer.from((await reader.read()).value!).toString()
      expect(received).toContain('id: ' + id + '\nevent: work_request.created\ndata: {"text":"line\\nbreak"}\n\n')
      expect(received).not.toContain('private')
    } finally { controller.abort() }
    await vi.waitFor(() => expect(detached).toHaveBeenCalledOnce())
    expect(clear).toHaveBeenCalled()
  })
})
