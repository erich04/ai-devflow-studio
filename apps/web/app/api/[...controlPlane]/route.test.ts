import { NextRequest } from 'next/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GET, POST, PUT } from './route'

const base = 'https://web.example'
const cookie = 'other=private; devflow_session=abc'
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

describe('control plane browser session forwarding', () => {
  it('forwards scoped usage and a bounded retry delay to the browser', async () => {
    vi.stubEnv('DEVFLOW_INTERNAL_API_BASE_URL', 'https://api.internal')
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ members: [] }))
      .mockResolvedValueOnce(Response.json({}, { status:429, headers:{'retry-after':'7'} }))
    vi.stubGlobal('fetch', fetcher)
    expect((await GET(new NextRequest(base + '/api/worker/jobs/usage?projectId=p',{ headers:{cookie} }))).status).toBe(200)
    const response = await POST(new NextRequest(base + '/api/worker/jobs', {
      method:'POST', body:'{}', headers:{cookie, 'content-type':'application/json', origin:base},
    }))
    expect(response.headers.get('retry-after')).toBe('7')
  })
  it('normalizes the JSON media type and forwards the origin check with only the session cookie', async () => {
    vi.stubEnv('DEVFLOW_INTERNAL_API_BASE_URL', 'https://api.internal')
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ created: false }, { status: 200 }))
    vi.stubGlobal('fetch', fetcher)
    const body = JSON.stringify({ projectId: 'p', payload: { argv: ['pwd'] } })
    const response = await POST(new NextRequest(base + '/api/worker/jobs', { method: 'POST', headers: { cookie,
      'content-type': 'APPLICATION/JSON  ; charset=utf-8', origin: base, 'sec-fetch-site': 'same-origin', authorization: 'Bearer other' }, body }))
    expect(await response.json()).toEqual({ created: false })
    const [url, init] = fetcher.mock.calls[0]!
    expect(url).toBe('https://api.internal/api/worker/jobs')
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' })
    expect(await new Response(init?.body).text()).toBe(body)
    expect(Object.fromEntries(new Headers(init?.headers))).toEqual({ accept: 'application/json', 'content-type': 'application/json',
      cookie: 'devflow_session=abc', origin: base, 'sec-fetch-site': 'same-origin' })
  })

  it.each(['%3B', '%20', '%C2%A0', '%00', '%09', '%0A', '%1F', '%7F'])('rejects invalid decoded session octets (%s) before forwarding', async encoded => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    const request = new NextRequest(base + '/api/organizations/org/quotas', {
      headers: { cookie: `devflow_session=a${encoded}b` },
    })
    expect(request.cookies.get('devflow_session')?.value).toBe('a' + decodeURIComponent(encoded) + 'b')
    expect((await GET(request)).status).toBe(401)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('blocks unrelated endpoints, anonymous reads, and non-JSON writes before fetching', async () => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    expect((await GET(new NextRequest(base + '/api/organizations/org/quotas'))).status).toBe(401)
    expect((await GET(new NextRequest(base + '/api/private', { headers: { cookie } }))).status).toBe(404)
    expect((await POST(new NextRequest(base + '/api/worker/jobs/claim', { method: 'POST', headers: { cookie } }))).status).toBe(404)
    expect((await PUT(new NextRequest(base + '/api/organizations/org/quotas', { method: 'PUT', headers: { cookie } }))).status).toBe(415)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('streams SSE incrementally and passes the disconnect signal, query and status through', async () => {
    const path = '/api/events/stream?projectId=project+b'
    const req = new NextRequest(base + path, { headers: { cookie } })
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({ start(c) { controller = c } })
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { headers: { 'content-type': 'TEXT/Event-Stream  ; charset=UTF-8' } }))
    vi.stubGlobal('fetch', fetcher)
    const response = await GET(req)
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(fetcher.mock.calls[0]?.[0]).toEqual(expect.stringContaining(path))
    expect(fetcher.mock.calls[0]?.[1]?.signal).toBe(req.signal)
    const reader = response.body!.getReader()
    controller.enqueue(new TextEncoder().encode('event: execution_job.updated\n\n'))
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('execution_job.updated')
    controller.close()
    fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }))
    expect((await GET(req)).status).toBe(404)
    fetcher.mockResolvedValueOnce(Response.json({}))
    expect((await GET(req)).status).toBe(502)
    fetcher.mockRejectedValueOnce(new Error('upstream offline'))
    expect((await GET(req)).status).toBe(503)
  })

  it('cancels a successful upstream response with an SSE media type suffix', async () => {
    const cancel = vi.fn()
    const response = new Response(new ReadableStream({ cancel }), { headers: { 'content-type': 'text/event-stream-extra' } })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response))
    const req = new NextRequest(base + '/api/events/stream?projectId=p', { headers: { cookie } })
    expect((await GET(req)).status).toBe(502)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('forwards valid x-devflow-trace-id both ways and drops invalid or credential-shaped trace headers', async () => {
    vi.stubEnv('DEVFLOW_INTERNAL_API_BASE_URL', 'https://api.internal')
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ jobs: [] }, { headers: { 'x-devflow-trace-id': 'trace-web-relay-1' } }))
      .mockResolvedValueOnce(Response.json({ jobs: [] }, { headers: { 'x-devflow-trace-id': 'sk-leaked-upstream' } }))
    vi.stubGlobal('fetch', fetcher)

    const validRes = await GET(new NextRequest(base + '/api/worker/jobs', {
      headers: { cookie, 'x-devflow-trace-id': 'trace-web-relay-1' },
    }))
    expect(validRes.status).toBe(200)
    expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get('x-devflow-trace-id')).toBe('trace-web-relay-1')
    expect(validRes.headers.get('x-devflow-trace-id')).toBe('trace-web-relay-1')

    const unsafeRes = await GET(new NextRequest(base + '/api/worker/jobs', {
      headers: { cookie, 'x-devflow-trace-id': 'sk-leaked-client' },
    }))
    expect(unsafeRes.status).toBe(200)
    expect(new Headers(fetcher.mock.calls[1]?.[1]?.headers).get('x-devflow-trace-id')).toBeNull()
    expect(unsafeRes.headers.get('x-devflow-trace-id')).toBeNull()
  })

  it('allows a review but never forwards worker context reads from a browser',async()=>{
    vi.stubEnv('DEVFLOW_INTERNAL_API_BASE_URL','https://api.internal')
    const forward = vi.fn<typeof fetch>().mockResolvedValue(Response.json({revision:1}))
    vi.stubGlobal('fetch',forward)
    const post = (verb:string)=>POST(new NextRequest(base+'/api/worker/jobs/job-1/'+verb,{
      method:'POST',headers:{cookie,'content-type':'application/json',origin:base},body:'{}' }))
    expect((await post('context')).status).toBe(404)
    expect((await post('lesson')).status).toBe(200)
    expect(forward).toHaveBeenCalledTimes(1)
  })

  it('limits queue request discovery to an authenticated project GET', async () => {
    vi.stubEnv('DEVFLOW_INTERNAL_API_BASE_URL','https://api.internal')
    const fetcher=vi.fn<typeof fetch>().mockResolvedValue(Response.json({workRequests:[]}))
    vi.stubGlobal('fetch',fetcher)
    const url=base+'/api/team/projects/p/work-requests'
    expect((await GET(new NextRequest(url))).status).toBe(401)
    expect((await POST(new NextRequest(url,{method:'POST',headers:{cookie}}))).status).toBe(404)
    expect((await GET(new NextRequest(url,{headers:{cookie}}))).status).toBe(200)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0]?.[0]).toBe('https://api.internal/api/team/projects/p/work-requests')
  })
})
it('forwards exactly the scoped run collaboration endpoint without trusting cross-origin hints or actor headers',async()=>{
  vi.stubEnv('DEVFLOW_INTERNAL_API_BASE_URL','https://api.internal')
  const fetcher=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({version:1}))
    .mockResolvedValueOnce(Response.json({error:'origin_mismatch'},{status:403}))
  vi.stubGlobal('fetch',fetcher)
  const path='/api/team/projects/shop/runs/run-123.1/collaboration'
  const headers={cookie,origin:'https://untrusted.invalid','x-devflow-user-id':'someone','content-type':'application/json'}
  expect((await GET(new NextRequest(base+path,{headers}))).status).toBe(200)
  expect((await POST(new NextRequest(base+path,{method:'POST',headers,body:'{}'}))).status).toBe(403)
  expect(fetcher.mock.calls[0]?.[0]).toBe('https://api.internal'+path)
  const forwarded=new Headers(fetcher.mock.calls[1]?.[1]?.headers)
  expect(forwarded.get('origin')).toBe(headers.origin)
  expect(forwarded.get('cookie')).toBe('devflow_session=abc')
  expect(forwarded.has('x-devflow-user-id')).toBe(false)
  expect((await PUT(new NextRequest(base+path,{method:'PUT',headers,body:'{}'}))).status).toBe(404)
  for(const url of [path+'/x',path.replace('shop','shop%2Fother'),path.replace('run-123','run%2Ftwo')]){
    expect((await GET(new NextRequest(base+url,{headers}))).status).toBe(404)
  }
  expect(fetcher).toHaveBeenCalledTimes(2)
})
