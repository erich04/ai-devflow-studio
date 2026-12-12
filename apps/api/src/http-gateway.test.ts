// @vitest-environment node
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { expect, it } from 'vitest'
import { createHttpGateway } from './http-gateway'

it('keeps lease settlement and probes available during request saturation and releases slots on disconnect', async () => {
  const gateway = createHttpGateway(undefined, { request: 1, stream: 1, lease: 1 })
  let notify!: (response: ServerResponse) => void
  const entered = new Promise<ServerResponse>(resolve => { notify = resolve })
  const server = createServer((req, res) => {
    const rejected = gateway(req, res, req.url!)
    if (rejected) { res.writeHead(rejected.status).end(); return }
    if (req.url === '/hold') notify(res)
    else res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('TCP required')
  const base = 'http://127.0.0.1:' + address.port
  try {
    const controller = new AbortController()
    const pending = fetch(base + '/hold', { signal: controller.signal }).catch(() => undefined)
    const closed = once(await entered, 'close')
    expect((await fetch(base + '/api/team')).status).toBe(503)
    expect((await fetch(base + '/api/worker/jobs/a/heartbeat', { method: 'POST' })).ok).toBe(true)
    expect((await fetch(base + '/api/worker/jobs/a/budget/settle', { method: 'POST' })).ok).toBe(true)
    expect((await fetch(base + '/ready')).ok).toBe(true)
    controller.abort()
    await Promise.all([closed, pending])
    expect((await fetch(base + '/api/team')).ok).toBe(true)
  } finally { server.closeAllConnections(); server.close() }
})
