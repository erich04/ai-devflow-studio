import type { IncomingMessage, ServerResponse } from 'node:http'
import { DEVFLOW_TRACE_HEADER, resolveOrCreateTraceId } from '@ai-devflow/shared'

// Bound incoming data only. Long-lived event streams and model responses may
// remain open after the request body has arrived.
export const ingressOptions = {
  joinDuplicateHeaders: true, headersTimeout: 10_000, requestTimeout: 30_000, connectionsCheckingInterval: 5_000,
}

function counters() {
  return { active: 0, peak: 0, admitted: 0, rejected: 0, completed: 0, disconnected: 0, serverErrors: 0 }
}

/** Per-listener load shedding before body buffering or a database checkout.
 * Durable organization and model quotas remain in Postgres. Never trust X-Forwarded-For.
 */
export function createHttpGateway(webUrl?: string, capacity = { stream: 64, request: 256, lease: 32 }) {
  const webOrigin = webUrl && new URL(webUrl).origin
  const peers = new Map<string, { count: number; expires: number }>()
  const stats = { stream: counters(), request: counters(), lease: counters(), forbidden: 0, rateLimited: 0 }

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

  function admit(request: IncomingMessage, response: ServerResponse, pathname: string) {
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
      stats.forbidden++
      return { status: 403, error: 'forbidden' }
    }
    if (request.method === 'OPTIONS' || ((request.method === 'GET' || request.method === 'HEAD') && (pathname === '/health' || pathname === '/ready'))) return
    if (request.method === 'POST' && pathname === '/api/desktop/pairing/exchange') {
      const retry = pairingRetry(request.socket.remoteAddress ?? 'unknown', performance.now())
      if (retry) {
        stats.rateLimited++
        response.setHeader('retry-after', retry)
        return { status: 429, error: 'rate_limited' }
      }
    }
    const lease = request.method === 'POST' &&
      /^\/api\/worker\/jobs\/[^/]+\/(heartbeat|complete|fail|budget\/settle)$/.test(pathname)
    const kind = lease ? 'lease' : pathname === '/api/events/stream' ? 'stream' : 'request'
    const lane = stats[kind]
    if (lane.active >= capacity[kind]) {
      lane.rejected++
      response.setHeader('retry-after', 1)
      return { status: 503, error: 'gateway_busy' }
    }
    lane.active++
    lane.admitted++
    lane.peak = Math.max(lane.peak, lane.active)
    return (finished: boolean) => {
      lane.active--
      if (finished) {
        lane.completed++
        if (response.statusCode >= 500) lane.serverErrors++
      } else lane.disconnected++
    }
  }

  function handle(handler: (request: IncomingMessage, response: ServerResponse, url: URL) => void | Promise<void>) {
    return async (request: IncomingMessage, response: ServerResponse) => {
      const reject = (status: number, error: string) => {
        if (response.destroyed || response.writableEnded) return
        if (response.headersSent) { response.destroy(); return }
        response.writeHead(status, {
          connection: 'close',
          'cache-control': 'no-store',
          'content-type': 'application/json; charset=utf-8',
        })
        response.end(JSON.stringify({ error }))
      }
      let url: URL
      try { url = new URL(request.url ?? '/', 'http://localhost') }
      catch { reject(400, 'bad_request'); return }

      const admission = admit(request, response, url.pathname)
      if (admission && typeof admission !== 'function') {
        reject(admission.status, admission.error)
        return
      }

      // A late response.end() after disconnect can change writableFinished.
      // Snapshot it at socket close, even when the route is still running.
      let finished: boolean | undefined
      let settled = false
      if (admission) {
        response.once('close', () => {
          finished = response.writableFinished
          if (settled) admission(finished)
        })
      }
      try {
        await handler(request, response, url)
      } catch {
        reject(500, 'internal_error')
      } finally {
        // A closed socket cannot cancel an already-running transaction. Conversely,
        // SSE handlers may return while the response remains open. Charge the lane
        // until both the handler and the response have finished, exactly once.
        settled = true
        if (admission && finished !== undefined) admission(finished)
      }
    }
  }

  return { handle, snapshot: () => structuredClone(stats) }
}

/** Process-lifetime totals. No path, user, peer, payload, or unbounded labels. */
export function reportGatewayStats(gateway: ReturnType<typeof createHttpGateway>, shutdown: AbortSignal) {
  if (shutdown.aborted) return
  const report = () => console.info(JSON.stringify({ event: 'gateway_stats', ...gateway.snapshot() }))
  const timer = setInterval(report, 60_000).unref()
  shutdown.addEventListener('abort', () => { clearInterval(timer); report() }, { once: true })
}

/** Readiness bypasses ordinary admission. Share the in-flight database check
 * across both slow and disconnected callers. A timeout is not cancellation.
 * Keep returning that failure until the underlying check has actually settled.
 */
export function createReadinessProbe(check: () => Promise<void>, timeoutMs = 2000) {
  let pending: Promise<void> | undefined
  return () => {
    if (pending) return pending
    pending = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Readiness timeout')), timeoutMs)
      const reset = () => {
        clearTimeout(timer)
        pending = undefined
      }
      Promise.resolve().then(check).then(
        () => { reset(); resolve() },
        error => { reset(); reject(error) },
      )
    })
    return pending
  }
}
