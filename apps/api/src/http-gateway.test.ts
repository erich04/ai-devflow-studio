// @vitest-environment node
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { expect, it, vi } from 'vitest'
import { createHttpGateway, createReadinessProbe, reportGatewayStats } from './http-gateway'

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

it('coalesces concurrent database probes and fails closed without piling up timed-out queries', async () => {
  vi.useFakeTimers()
  try {
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const check = vi.fn(async () => {}).mockReturnValueOnce(pending)
    const ready = createReadinessProbe(check, 1500)
    const results = Promise.allSettled(Array.from({ length: 32 }, () => ready()))
    await vi.advanceTimersByTimeAsync(1500)
    expect((await results).every(r => r.status === 'rejected')).toBe(true)
    await expect(ready()).rejects.toThrow('Readiness timeout')
    expect(check).toHaveBeenCalledOnce()
    release()
    await vi.advanceTimersByTimeAsync(1)
    await expect(ready()).resolves.toBeUndefined()
    expect(check).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

it('does not cache success or failure between independent probes', async () => {
  const check = vi.fn(async () => {}).mockRejectedValueOnce(new Error('not connected'))
  const ready = createReadinessProbe(check)
  await expect(ready()).rejects.toThrow('not connected')
  await ready()
  await ready()
  expect(check).toHaveBeenCalledTimes(3)
})

it('accounts for overlapping requests and streams without publishing identifying fields', async () => {
  const gateway = createHttpGateway('https://trusted.example', { request: 8, stream: 2, lease: 1 })
  const admitted: ServerResponse[] = []
  let notify!: () => void
  const held = new Promise<void>(resolve => {
    notify = () => { if (admitted.length === 10) resolve() }
  })
  const server = createServer((req, res) => {
    const rejected = gateway(req, res, new URL(req.url!, 'http://localhost').pathname)
    if (rejected) { res.writeHead(rejected.status).end(); return }
    if (req.url?.includes('?hold')) { admitted.push(res); notify(); return }
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('TCP required')
  const base = 'http://127.0.0.1:' + address.port
  const request = async (path: string, init?: RequestInit) => {
    const response = await fetch(base + path, { signal: AbortSignal.timeout(4000), ...init })
    await response.text()
    return response.status
  }
  const stream = '/api/events/stream'
  const batch = Promise.all(Array.from({ length: 10 }, (_, i) =>
    request((i < 8 ? '/private-name' : stream) + '?hold').catch(() => 0)))
  try {
    await held
    const overload = await Promise.all(Array.from({ length: 24 }, (_, i) => request(i % 2 ? '/private-name' : stream)))
    expect(overload).toEqual(new Array(24).fill(503))
    expect(await request('/api/worker/jobs/secret-id/heartbeat', { method: 'POST' })).toBe(200)
    expect(await request('/ready')).toBe(200)
    expect(await request('/private-name', { method: 'POST', headers: { origin: 'https://wrong.example' } })).toBe(403)
    expect(gateway.snapshot()).toMatchObject({
      request: { active: 8, peak: 8, rejected: 12 },
      stream: { active: 2, peak: 2, rejected: 12 },
      lease: { active: 0, peak: 1, admitted: 1 },
      forbidden: 1,
    })
    for (const res of admitted) res.end()
    expect(await batch).toEqual(new Array(10).fill(200))
    expect(await request('/normal')).toBe(200)
    expect(gateway.snapshot().request).toMatchObject({ admitted: 9, active: 0, completed: 9 })
    expect(JSON.stringify(gateway.snapshot())).not.toMatch(/private-name|secret-id|example|127\.0\.0\.1|hold/)
  } finally { server.closeAllConnections(); server.close(); await batch }
})

it('emits aggregates once per minute, then once at shutdown and never after shutdown', () => {
  vi.useFakeTimers()
  const sink = vi.spyOn(console,'info').mockImplementation(() => {})
  try {
    const controller = new AbortController()
    const gateway = createHttpGateway()
    reportGatewayStats(gateway, controller.signal)
    vi.advanceTimersByTime(59_999)
    expect(sink).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(JSON.parse(sink.mock.calls[0]![0])).toEqual({ event:'gateway_stats', ...gateway.snapshot() })
    controller.abort()
    reportGatewayStats(gateway, controller.signal)
    vi.advanceTimersByTime(60_000)
    expect(sink).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  } finally { sink.mockRestore(); vi.useRealTimers() }
})
