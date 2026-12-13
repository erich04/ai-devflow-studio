import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { pipeline } from 'node:stream/promises'

const packagePath = /^(?:@[\w~-][\w.~-]*(?:%2f|\/))?[\w~][\w.~-]*(?:\/-\/[\w~][\w.~+-]*\.tgz)?$/iu

/** A short-lived package reader, not a general HTTP or CONNECT proxy. The
 * caller controls a package name but never the origin, headers, or method. */
export async function createNpmMirror(get: (url: string, init: RequestInit) => Promise<Response> = fetch) {
  const prefix = `/${randomUUID()}/`
  const lifetime = new AbortController()
  let quota = 1024
  const server = createServer({ requestTimeout: 30_000 }, async (request, response) => {
    const target = request.url ?? ''
    const path = target.slice(prefix.length)
    if (request.method !== 'GET' || !target.startsWith(prefix) || path.length > 512 ||
        !packagePath.test(path) || --quota < 0) {
      response.writeHead(403).end()
      return
    }
    const client = new AbortController()
    response.once('close', () => client.abort())
    try {
      const signal = AbortSignal.any([client.signal, lifetime.signal, AbortSignal.timeout(60_000)])
      const result = await get(`https://registry.npmjs.org/${path}`, { redirect: 'error', signal })
      if (!result.ok || !result.body) {
        await result.body?.cancel()
        response.writeHead(result.status === 404 ? 404 : 502).end()
        return
      }
      response.writeHead(200, { 'content-type': path.endsWith('.tgz') ? 'application/octet-stream' : 'application/json' })
      await pipeline(Readable.fromWeb(result.body as NodeReadableStream<Uint8Array>), response, { signal })
    } catch {
      if (!response.headersSent) response.writeHead(502).end()
      else response.destroy()
    }
  })
  server.maxConnections = 16
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('Cannot bind npm mirror')
  }
  return {
    port: address.port,
    url: `http://127.0.0.1:${address.port}${prefix}`,
    close() {
      lifetime.abort()
      server.close()
      server.closeAllConnections()
    },
  }
}
