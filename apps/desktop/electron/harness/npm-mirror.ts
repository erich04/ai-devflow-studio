import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { pipeline } from 'node:stream/promises'

const packagePath = /^(?:@[\w~-][\w.~-]*(?:%2f|\/))?[\w~][\w.~-]*(?:\/-\/[\w~][\w.~+-]*\.tgz)?$/iu

const registry = 'https://registry.npmjs.org/'

// pnpm would otherwise pin the public HTTPS URL into a newly created lock
// even though the package metadata was fetched through the private reader.
async function localTarballs(body: Readable, local: string) {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of body) {
    bytes += chunk.length
    if (bytes > 12 * 1024 * 1024) throw new Error('Registry metadata exceeds the download limit')
    chunks.push(chunk)
  }
  const record = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  for (const version of Object.values(record.versions ?? {}) as { dist?: { tarball?: string } }[]) {
    const url = version?.dist?.tarball
    if (!version?.dist || typeof url !== 'string' || !url.startsWith(registry)) continue
    const file = url.slice(registry.length)
    if (file.endsWith('.tgz') && packagePath.test(file)) version.dist.tarball = local + file
  }
  return JSON.stringify(record)
}

/** Only package names supplied by the command cross this boundary. */
export async function createNpmMirror(get: (url: string, init: RequestInit) => Promise<Response> = fetch) {
  const prefix = `/${randomUUID()}/`
  const lifetime = new AbortController()
  let quota = 1024
  const server = createServer({ requestTimeout: 30_000 }, async (request, response) => {
    const target = request.url ?? ''
    const path = target.slice(prefix.length)
    if (request.method !== 'GET' || !target.startsWith(prefix) || path.length > 512 ||
        (!packagePath.test(path) && !/^pnpm\/\d+\.\d+\.\d+$/u.test(path)) || --quota < 0) {
      response.writeHead(403).end()
      return
    }
    const client = new AbortController()
    response.once('close', () => client.abort())
    try {
      const signal = AbortSignal.any([client.signal, lifetime.signal, AbortSignal.timeout(60_000)])
      const tarball = path.includes('/-/') && path.endsWith('.tgz')
      const corepack = path.startsWith('pnpm/')
      const result = await get(registry + path, {
        redirect: 'error', signal,
        ...(!tarball && !corepack && { headers: { accept: 'application/vnd.npm.install-v1+json' } }),
      })
      if (!result.ok || !result.body) {
        await result.body?.cancel()
        response.writeHead(result.status === 404 ? 404 : 502).end()
        return
      }
      const body = Readable.fromWeb(result.body as NodeReadableStream<Uint8Array>)
      response.setHeader('content-type', tarball ? 'application/octet-stream' : 'application/json')
      if (tarball || corepack) await pipeline(body, response, { signal })
      else response.end(await localTarballs(body, url))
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
  const url = `http://127.0.0.1:${address.port}${prefix}`
  return {
    port: address.port,
    url,
    close() {
      lifetime.abort()
      server.close()
      server.closeAllConnections()
    },
  }
}
