import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import { DEVFLOW_TRACE_HEADER, isValidTraceId, redactSecrets } from '@ai-devflow/shared'
import { once } from 'node:events'
import { isIP, type TcpSocketConnectOpts } from 'node:net'
import { verifyRunToken, type EgressScope, type RunTokenClaims } from './run-token'
import { EgressDenied, pinEgressAddress, resolveEgressDns, validateProviderOrigin, type ResolveDns } from './egress-address'
export * from './run-token'
export * from './egress-address'

const providers = {
  openai: { origin: 'https://api.openai.com', scope: 'llm:openai' },
  anthropic: { origin: 'https://api.anthropic.com', scope: 'llm:anthropic' },
  deepseek: { origin: 'https://api.deepseek.com', scope: 'llm:deepseek' },
  github: { origin: 'https://api.github.com', scope: 'git:github' },
} as const
export type EgressProvider = keyof typeof providers
// Issued by the host proxy only. Upstream response headers are never passed through.
export const EGRESS_DELIVERY_HEADER = 'x-devflow-egress-delivery'
export interface CredentialStore {
  getCredential(orgId: string, provider: EgressProvider): string | null | Promise<string | null>
}
export interface EgressAuditRecord {
  traceId: string | null
  timestamp: string
  orgId: string | null
  projectId: string | null
  runId: string | null
  host: string | null
  scope: EgressScope | null
  decision: 'allow' | 'deny'
  statusCode: number
  reason: string
}
export interface EgressProxyOptions {
  signingSecret: string | Buffer
  credentialStore: CredentialStore
  providerOrigins?: Partial<Record<EgressProvider,string>>
  allowTunFakeIp?: boolean
  allowLoopbackTestUpstreams?: boolean
  testUpstreamOverrides?: Partial<Record<EgressProvider,string>>
  resolveDns?: ResolveDns
  onAudit?(record: EgressAuditRecord): void
  auditCapacity?: number
  maxBodyBytes?: number
  timeoutMs?: number
}
function route(raw: string) {
  // Pass origin-form paths to a fixed provider. The caller cannot supply a destination URL.
  const match = /^\/v1\/(?:(?:llm\/(openai|deepseek|anthropic))|(?:git\/(github)))(\/[^#]*)$/.exec(raw)
  if (!match || match[3]!.startsWith('//') || /[\\\x00-\x20]/.test(raw)) throw new EgressDenied(403, 'route_denied')
  return { provider: (match[1] ?? match[2]) as EgressProvider, path: match[3]! }
}
async function readBounded(message: IncomingMessage, max: number, status: number) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of message.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > max) throw new EgressDenied(status, 'body_too_large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
function boundedOption(value: number, max: number, min = 1) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid proxy limit')
  return value
}
function authorizedClaims(req: IncomingMessage, key: string | Buffer) {
  const header = req.headers['x-devflow-run-token'] ?? req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1]
  if (typeof header !== 'string') throw new EgressDenied(401, 'invalid_run_token')
  try { return { claims: verifyRunToken(header, key), token: header } }
  catch { throw new EgressDenied(401, 'invalid_run_token') }
}
function requestHeaders(req: IncomingMessage, provider: EgressProvider, secret: string) {
  const headers: Record<string,string> = { 'accept-encoding': 'identity', 'user-agent': 'devflow-egress' }
  for (const name of ['content-type','accept','anthropic-version','x-github-api-version']) {
    const value = req.headers[name]
    if (typeof value === 'string') headers[name] = value
  }
  if (provider === 'anthropic') headers['x-api-key'] = secret
  else headers.authorization = 'Bearer ' + secret
  return headers
}

export class EgressCredentialProxy {
  readonly server: http.Server
  private readonly audits: EgressAuditRecord[] = []
  private readonly capacity: number
  private readonly maxBody: number
  private readonly timeout: number
  constructor(private readonly options: EgressProxyOptions) {
    this.capacity = boundedOption(options.auditCapacity ?? 256, 65_536, 0)
    this.maxBody = boundedOption(options.maxBodyBytes ?? 4_194_304, 32 * 1_048_576)
    this.timeout = boundedOption(options.timeoutMs ?? 30_000, 300_000)
    this.server = http.createServer({ requestTimeout: this.timeout, headersTimeout: this.timeout },
      (req, res) => { void this.handle(req, res).catch(() => res.destroy()) })
  }
  async listen(port = 0, host = '127.0.0.1') {
    this.server.listen(port, host)
    await once(this.server, 'listening')
    const address = this.server.address()
    if (!address || typeof address === 'string') throw new Error('TCP listener required')
    return `http://${isIP(address.address) === 6 ? '[' + address.address + ']' : address.address}:${address.port}`
  }
  async close() {
    if (!this.server.listening) return
    const closed = once(this.server, 'close')
    this.server.close()
    this.server.closeAllConnections()
    await closed
  }
  getAuditRecords() { return this.audits.map(record => ({ ...record })) }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    let claims: RunTokenClaims | undefined
    let host: string | null = null, scope: EgressScope | null = null
    let token = '', credential = ''
    let dispatched = false
    let status = 502, reason = 'upstream_failure', decision: 'allow' | 'deny' = 'deny'
    const controller = new AbortController()
    const abort = () => controller.abort()
    const timer = setTimeout(abort, this.timeout)
    res.once('close', abort)
    const forward = async () => {
      const auth = authorizedClaims(req, this.options.signingSecret)
      claims = auth.claims
      token = auth.token
      const { provider, path } = route(req.url ?? '')
      const config = providers[provider]
      scope = config.scope
      if (!claims.allowedScopes.includes(scope)) throw new EgressDenied(403, 'scope_denied')
      const override = this.options.allowLoopbackTestUpstreams === true && this.options.testUpstreamOverrides?.[provider]
      const target = validateProviderOrigin(override || this.options.providerOrigins?.[provider] || config.origin, Boolean(override), this.options.allowTunFakeIp)
      host = target.host
      if (!claims.allowedHosts.includes(host)) throw new EgressDenied(403, 'host_denied')
      const method = req.method ?? ''
      if (!['GET','POST','PATCH','PUT','DELETE','HEAD'].includes(method)) throw new EgressDenied(405, 'method_denied')
      const lookup = await pinEgressAddress(host, this.options.resolveDns ?? resolveEgressDns, target.loopback, this.options.allowTunFakeIp)
      const body = await readBounded(req, this.maxBody, 413)
      controller.signal.throwIfAborted()
      credential = await this.options.credentialStore.getCredential(claims.orgId, provider) ?? ''
      controller.signal.throwIfAborted()
      // Recheck expiry after DNS, body upload and credential lookup.
      authorizedClaims(req, this.options.signingSecret)
      if (!credential || /[\r\n]/.test(credential)) throw new EgressDenied(502, 'credential_unavailable')
      const transport = target.url.protocol === 'https:' ? https : http
      const options: http.RequestOptions & Pick<TcpSocketConnectOpts, 'autoSelectFamily'> = {
        method, path: path === '/chat/completions' && (provider === 'openai' || provider === 'deepseek') ? '/v1' + path : path,
        lookup, agent: false, autoSelectFamily: false,
        signal: controller.signal, headers: requestHeaders(req, provider, credential),
      }
      const outbound = transport.request(target.url, options)
      dispatched = true
      const received = once(outbound, 'response')
      // Keep a listener for late socket errors after response headers have arrived.
      outbound.on('error', () => {})
      outbound.end(body)
      const [response] = await received as [IncomingMessage]
      try {
        if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') throw new EgressDenied(502, 'encoded_response')
        const upstreamStatus = response.statusCode ?? 502
        if (upstreamStatus >= 300 && upstreamStatus < 400) throw new EgressDenied(502, 'redirect_blocked')
        const bytes = await readBounded(response, this.maxBody, 502)
        // Buffer before sending headers or bytes so secrets split across chunks cannot escape.
        if (bytes.includes(credential) || bytes.includes(token)) {
          return { status: upstreamStatus, type: 'text/plain', bytes: Buffer.from('[REDACTED]') }
        }
        const media = response.headers['content-type']?.split(';')[0]?.trim().toLowerCase()
        const type = media && ['application/json','text/plain','text/event-stream'].includes(media) ? media : 'application/octet-stream'
        return { status: upstreamStatus, type, bytes }
      } finally { response.destroy() }
    }
    try {
      const aborted = new Promise<never>((_, reject) =>
        controller.signal.addEventListener('abort', () => reject(new EgressDenied(504, 'request_aborted')), { once: true }))
      const output = await Promise.race([forward(), aborted])
      status = output.status
      reason = 'forwarded'
      decision = 'allow'
      res.writeHead(status, { 'content-type': output.type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
      res.end(output.bytes)
    } catch (error) {
      if (error instanceof EgressDenied) { status = error.status; reason = error.reason }
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close',
        ...(!dispatched && { [EGRESS_DELIVERY_HEADER]: 'not_sent' }) })
      res.end(JSON.stringify({ error: reason }))
    } finally {
      clearTimeout(timer)
      res.removeListener('close', abort)
      controller.abort()
      const scrub = (value: string | undefined | null) =>
        value && [credential, token].some(secret => secret && value.includes(secret)) ? '[REDACTED]' : value ?? null
      const header = req.headers[DEVFLOW_TRACE_HEADER]
      const credentials = [req.headers['x-devflow-run-token'], req.headers.authorization?.replace(/^Bearer /i, ''), credential]
      const traceId = isValidTraceId(header) && !redactSecrets(header).redacted &&
        !credentials.some(value => typeof value === 'string' && value && header.includes(value)) ? header : null
      const record: EgressAuditRecord = { traceId, timestamp: new Date().toISOString(), orgId: scrub(claims?.orgId),
        projectId: scrub(claims?.projectId), runId: scrub(claims?.runId), host: scrub(host), scope, statusCode: status, reason, decision }
      if (this.capacity) {
        if (this.audits.length >= this.capacity) this.audits.shift()
        this.audits.push(record)
      }
      this.options.onAudit?.({ ...record })
    }
  }
}
