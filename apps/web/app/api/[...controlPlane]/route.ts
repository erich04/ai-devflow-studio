// Keep the API origin private and support credentialed SSE across split Web/API deployments.
import type { NextRequest } from 'next/server'
import { DEVFLOW_TRACE_HEADER, isValidTraceId } from '@ai-devflow/shared'
import { resolveDevFlowApiBaseUrl } from '../../lib/devflow-api'

const paths: Record<string, RegExp> = {
  GET: /^\/api\/(?:team\/projects\/[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}\/work-requests|organizations\/[^/]+\/(?:quotas|security-audit)|projects\/[^/]+\/memory-bank|worker\/jobs(?:\/usage|\/[^/]+\/events)?|events\/stream)$/,
  PUT: /^\/api\/organizations\/[^/]+\/quotas$/,
  POST: /^\/api\/worker\/jobs(?:\/[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}\/lesson)?$/,
}

function mediaType(headers: Headers) {
  return headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
}

async function forward(request: NextRequest) {
  const { pathname, search } = request.nextUrl
  const collaboration = /^(?:GET|POST)$/u.test(request.method) &&
    /^\/api\/team\/projects\/[\w-]{1,128}\/runs\/[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}\/collaboration$/u.test(pathname)
  if (!collaboration && !paths[request.method]?.test(pathname)) return new Response(null, { status: 404 })
  const session = request.cookies.get('devflow_session')?.value
  if (!session || /[;\s\x00-\x1f\x7f]/u.test(session)) return new Response(null, { status: 401 })
  const writing = request.method !== 'GET'
  if (writing && mediaType(request.headers) !== 'application/json') {
    return new Response(null, { status: 415 })
  }
  const stream = pathname === '/api/events/stream'
  try {
    const headers = new Headers({ accept: stream ? 'text/event-stream' : 'application/json', cookie: `devflow_session=${session}` })
    const incomingTrace = request.headers.get(DEVFLOW_TRACE_HEADER)
    if (isValidTraceId(incomingTrace)) headers.set(DEVFLOW_TRACE_HEADER, incomingTrace)
    if (writing) {
      headers.set('content-type', 'application/json')
      // Preserve the backend's browser-origin checks on cookie-authenticated writes.
      for (const name of ['origin', 'sec-fetch-site']) {
        const value = request.headers.get(name)
        if (value !== null) headers.set(name, value)
      }
    }
    const init: RequestInit & { duplex?: 'half' } = {
      method: request.method, redirect: 'error', cache: 'no-store', signal: request.signal,
      headers,
      ...(writing ? { body: request.body, duplex: 'half' } : {}),
    }
    const upstream = await fetch(resolveDevFlowApiBaseUrl() + pathname + search, init)
    if (stream && upstream.ok && mediaType(upstream.headers) !== 'text/event-stream') {
      await upstream.body?.cancel()
      return new Response(null, { status: 502 })
    }
    const upstreamTrace = upstream.headers.get(DEVFLOW_TRACE_HEADER)
    const retry = upstream.headers.get('retry-after')
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        'content-type': stream && upstream.ok ? 'text/event-stream' : 'application/json',
        'cache-control': 'private, no-store',
        ...(upstream.status === 429 && retry && /^[1-9]\d{0,3}$/.test(retry) ? { 'retry-after': retry } : {}),
        ...(stream ? { 'x-accel-buffering': 'no' } : {}),
        ...(isValidTraceId(upstreamTrace) ? { [DEVFLOW_TRACE_HEADER]: upstreamTrace } : {}),
      },
    })
  } catch {
    return new Response(null, { status: 503 })
  }
}

export { forward as GET, forward as PUT, forward as POST }
