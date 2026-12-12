import type { IncomingMessage, ServerResponse } from 'node:http'
import { DEVFLOW_TRACE_HEADER, resolveOrCreateTraceId } from '@ai-devflow/shared'

/** Per-listener load shedding before body buffering or a database checkout.
 * Durable organization and model quotas remain in Postgres. Never trust X-Forwarded-For.
 */
export function createHttpGateway(webUrl?: string, capacity = { stream: 64, request: 256, lease: 32 }) {
  const webOrigin = webUrl && new URL(webUrl).origin
  const peers = new Map<string, { count: number; expires: number }>()
  const active = { stream: 0, request: 0, lease: 0 }

  function pairingRetry(peer: string, now: number) {
    // Fixed windows in insertion order, bounded even under address churn.
    for (const [key, value] of peers) {
      if (value.expires > now) break
      peers.delete(key)
    }
    let window = peers.get(peer)
    if (!window) {
      if (peers.size >= 4096) return 60
      window = { count: 0, expires: now + 60_000 }
      peers.set(peer, window)
    }
    if (window.count >= 10) return Math.ceil((window.expires - now) / 1000)
    window.count++
    return 0
  }

  return (request: IncomingMessage, response: ServerResponse, pathname: string) => {
    const traceId = resolveOrCreateTraceId(request.headers[DEVFLOW_TRACE_HEADER])
    request.headers[DEVFLOW_TRACE_HEADER] = traceId
    response.setHeader(DEVFLOW_TRACE_HEADER, traceId)
    response.setHeader('vary', 'Origin')
    response.setHeader('access-control-expose-headers', DEVFLOW_TRACE_HEADER + ', retry-after')
    const origin = request.headers.origin
    const trustedOrigin = origin !== undefined && origin !== 'null' && origin === webOrigin
    if (trustedOrigin) {
      response.setHeader('access-control-allow-origin', origin)
      response.setHeader('access-control-allow-credentials', 'true')
    }
    const site = request.headers['sec-fetch-site']
    if (['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(request.method ?? '') &&
        (site === 'cross-site' || (!trustedOrigin && (origin !== undefined || site !== undefined)))) {
      return { status: 403, error: 'forbidden' }
    }
    if (request.method === 'OPTIONS' || pathname === '/health' || pathname === '/ready') return
    if (request.method === 'POST' && pathname === '/api/desktop/pairing/exchange') {
      const retry = pairingRetry(request.socket.remoteAddress ?? 'unknown', performance.now())
      if (retry) {
        response.setHeader('retry-after', retry)
        return { status: 429, error: 'rate_limited' }
      }
    }
    const lease = request.method === 'POST' &&
      /^\/api\/worker\/jobs\/[^/]+\/(heartbeat|complete|fail|budget\/settle)$/.test(pathname)
    const kind = lease ? 'lease' : pathname === '/api/events/stream' ? 'stream' : 'request'
    if (active[kind] >= capacity[kind]) {
      response.setHeader('retry-after', 1)
      return { status: 503, error: 'gateway_busy' }
    }
    active[kind]++
    response.once('close', () => { active[kind]-- })
    return
  }
}
