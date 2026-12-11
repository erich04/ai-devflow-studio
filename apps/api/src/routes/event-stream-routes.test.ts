// @vitest-environment node
import http from 'node:http'
import { once } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSeedTeamRepository } from '../repositories/team-repository'
import type { RequestPrincipal } from '../auth/request-auth'
import { TenantEventBus, handleEventStreamRequest } from './event-stream-routes'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); vi.restoreAllMocks() })
async function fixture() {
  const team = createSeedTeamRepository()
  const session = (await team.resolveBrowserSession('acct-demo-u-yu'))!
  const principal: RequestPrincipal = { session, authentication: { kind: 'session_cookie', tokenRecordId: null } }
  const bus = new TenantEventBus(3)
  const server = http.createServer((req, res) => {
    void handleEventStreamRequest(req, res, { principal: req.headers.authorization ? principal : null,
      repository: team.security, bus, keepaliveMs: 15 }).catch(() => res.destroy())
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
  return { url: 'http://127.0.0.1:' + address.port + '/api/events/stream', bus, session, team }
}

describe('tenant event streams', () => {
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
