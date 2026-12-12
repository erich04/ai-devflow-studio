import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { createServer } from 'node:https'
import { basename } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isTenantIdentifier, parseWorkRequestCreate, redactSensitiveText, WORK_REQUEST_BODY_MAX_LENGTH, WORK_REQUEST_TITLE_MAX_LENGTH,
  type CreateWorkRequestInput } from '@ai-devflow/shared'
import { createWorkerPrincipalResolver, singleHeader, type HeaderInput } from '../auth/worker-auth'
import { resolveSessionCookie, parseCookieHeader, SESSION_COOKIE_NAME } from '../auth/session-cookie'
import { readBearerToken } from '../auth/session'
import type { RequestPrincipal } from '../auth/request-auth'
import { createGitHubOAuthClient, type GitHubOAuthClient } from '../auth/github-oauth'
import { resolveTeamDbConfig, type TeamDbRepositoryClient } from '../db/client'
import { withTenantTransaction } from '../db/tenant-context'
import { handleEventStreamRequest, TenantEventBus } from './event-stream-routes'
import { createWorkerBudgetAdapter, resolveWorkerJobRoute } from './worker-job-routes'
import type { TeamRepository } from '../repositories/team-repository'
import type { ExecutionJobRepository } from '../repositories/execution-job-repository'
import { MAX_JSON_BODY_BYTES, RequestBodyTooLargeError } from '../http-json-body'
import { isPilotAgentCredentialKey } from '../agent-credentials'
import { createHttpGateway, createReadinessProbe, ingressOptions, reportGatewayStats } from '../http-gateway'
import { createCorsPreflightHeaders, resolveApiRouteRequest } from '../server-request'

export interface WebhookAssignment { orgId: string; projectId: string; actorId: string; repositoryId?: string }
export interface GitHubDelivery extends WebhookAssignment {
  repository: string; installationId: string; deliveryId: string; eventType: string; payloadSha256: string
  workRequest: CreateWorkRequestInput & { source: 'github_webhook' }
}
type Receipt = { outcome: 'created'; workRequestId: string } | { outcome: 'duplicate' | 'denied' }
export interface GitHubWebhookOptions {
  signingSecret?: string | Buffer
  resolveAssignment(repository: string, installationId: string, repositoryId?: string): Promise<WebhookAssignment | null>
  deliveries: { accept(delivery: GitHubDelivery): Promise<Receipt> }
  bus: TenantEventBus
}

export class PostgresGitHubDeliveryStore {
  constructor(private readonly db: TeamDbRepositoryClient) {}
  accept(d: GitHubDelivery): Promise<Receipt> {
    return withTenantTransaction(this.db, d.orgId, async tx => {
      // An operator assigns a real tenant service user. Recheck active membership and
      // the project before taking the delivery ID, even for a replay.
      const [allowed] = await tx.query(`SELECT 1 FROM projects p JOIN organizations o ON o.id=p.organization_id
        JOIN users u ON u.organization_id=o.id JOIN organization_memberships m ON m.user_id=u.id AND m.organization_id=o.id
        WHERE o.id=$1 AND p.id=$2 AND u.id=$3 AND o.status='active' AND m.status='active'
        AND (u.role='owner' OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=p.id AND pm.user_id=u.id FOR SHARE OF pm))
        FOR SHARE OF p,o,u,m`, [d.orgId, d.projectId, d.actorId])
      if (!allowed) return { outcome: 'denied' }
      const fields = [d.deliveryId, d.orgId, d.projectId, d.eventType, d.installationId, d.repository, d.payloadSha256]
      const [inserted] = await tx.query(`INSERT INTO github_webhook_deliveries
        (delivery_id, organization_id, project_id, event_type, installation_id, repository, payload_sha256)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (delivery_id) DO NOTHING RETURNING delivery_id`, fields)
      if (!inserted) {
        const [same] = await tx.query(`SELECT 1 FROM github_webhook_deliveries WHERE delivery_id=$1 AND organization_id=$2
          AND project_id=$3 AND event_type=$4 AND installation_id=$5 AND repository=$6 AND payload_sha256=$7`, fields)
        return { outcome: same ? 'duplicate' : 'denied' }
      }
      const workRequestId = randomUUID()
      await tx.query(`INSERT INTO work_requests
        (id,organization_id,project_id,title,request,status,created_by_user_id,source)
        VALUES ($1,$2,$3,$4,$5,'open',$6,$7)`,
        [workRequestId, d.orgId, d.projectId, d.workRequest.title, d.workRequest.request, d.actorId, d.workRequest.source])
      await tx.query('UPDATE github_webhook_deliveries SET work_request_id=$3 WHERE delivery_id=$1 AND organization_id=$2',
        [d.deliveryId, d.orgId, workRequestId])
      await tx.query(`INSERT INTO security_audit_events
        (id,organization_id,event_type,actor_id,actor_kind,project_id,trace_id,action,result,reason,metadata_json)
        VALUES ($1,$2,'github_webhook_received',$3,'github_app',$4,$5,'work_request.create','allowed','Signed GitHub delivery',$6::jsonb)`,
        [randomUUID(), d.orgId, d.actorId, d.projectId, d.deliveryId, JSON.stringify({ workRequestId, repository: d.repository, source: d.workRequest.source })])
      return { outcome: 'created', workRequestId }
    })
  }
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
export async function resolveGitHubWebhookRoute(input: {
  method: string; pathname: string; headers: HeaderInput; rawBody: string | Buffer
}, options: GitHubWebhookOptions) {
  if (input.method !== 'POST' || input.pathname !== '/api/webhooks/github') return null
  const fail = (status: number, error: string) => ({ status, body: { error } })
  let signature: string | undefined
  try { signature = singleHeader(input.headers, 'x-hub-signature-256') } catch { /* invalid signature */ }
  if (!options.signingSecret?.length || (typeof options.signingSecret === 'string' && !options.signingSecret.trim()) ||
      !signature || !/^sha256=[a-f0-9]{64}$/.test(signature) ||
      !(typeof input.rawBody === 'string' || Buffer.isBuffer(input.rawBody)) ||
      !timingSafeEqual(createHmac('sha256', options.signingSecret).update(input.rawBody).digest(), Buffer.from(signature.slice(7), 'hex')))
    return fail(401, 'unauthorized')

  let deliveryId, eventType, data
  try {
    deliveryId = singleHeader(input.headers, 'x-github-delivery')
    eventType = singleHeader(input.headers, 'x-github-event')
    data = object(JSON.parse(input.rawBody.toString()))
  } catch { return fail(400, 'bad_request') }
  if (!deliveryId || !/^[a-zA-Z0-9_-]{1,128}$/.test(deliveryId) || !eventType ||
      !['issues', 'issue_comment', 'pull_request', 'ping'].includes(eventType)) return fail(400, 'bad_request')
  if (eventType === 'ping') return { status: 200, body: { ok: true, event: 'ping' } }

  const fullName = object(data.repository).full_name
  const id = object(data.installation).id
  if (typeof fullName !== 'string' || !/^[a-z0-9_.-]{1,100}\/[a-z0-9_.-]{1,100}$/i.test(fullName) ||
      !((typeof id === 'number' && Number.isSafeInteger(id)) || typeof id === 'string') || !/^[1-9]\d{0,19}$/.test(String(id)))
    return fail(400, 'bad_request')
  const repository = fullName.toLowerCase()
  const installationId = String(id)
  const rawId = object(data.repository).id
  if (rawId !== undefined && !((typeof rawId === 'string' || Number.isSafeInteger(rawId)) && /^[1-9]\d{0,19}$/.test(String(rawId))))
    return fail(400, 'bad_request')
  const repositoryId = rawId === undefined ? undefined : String(rawId)
  const assignment = await options.resolveAssignment(repository, installationId, repositoryId)
  if (!assignment || (assignment.repositoryId !== undefined && assignment.repositoryId !== repositoryId) ||
      ![assignment.orgId, assignment.projectId, assignment.actorId].every(isTenantIdentifier)) return fail(403, 'forbidden')
  const topic = object(eventType === 'pull_request' ? data.pull_request : data.issue)
  const body = eventType === 'issue_comment' ? object(data.comment).body : topic.body
  let create: CreateWorkRequestInput
  try {
    const bounded = (value: unknown, max: number) => {
      if (typeof value !== 'string') return value
      const safe = redactSensitiveText(value).value
      return safe.length > max ? safe.slice(0,max-1) + '…' : safe
    }
    create = parseWorkRequestCreate({ projectId: assignment.projectId, title: bounded(topic.title, WORK_REQUEST_TITLE_MAX_LENGTH),
      request: bounded(body || topic.title, WORK_REQUEST_BODY_MAX_LENGTH), expiresAt: null, idempotencyKey: 'github-' + deliveryId })
  } catch { return fail(400, 'invalid_work_request') }
  const receipt = await options.deliveries.accept({ ...assignment, repository, installationId, deliveryId, eventType,
    payloadSha256: createHash('sha256').update(input.rawBody).digest('hex'), workRequest: { ...create, source: 'github_webhook' } })
  if (receipt.outcome === 'duplicate') return { status: 200, body: { ok: true, deduplicated: true } }
  if (receipt.outcome !== 'created') return fail(403, 'forbidden')
  options.bus.publish({ orgId: assignment.orgId, projectId: assignment.projectId, type: 'work_request.created',
    payload: { workRequestId: receipt.workRequestId, source: 'github_webhook' } })
  return { status: 201, body: { ok: true, workRequestId: receipt.workRequestId } }
}

interface CloudIngressOptions extends GitHubWebhookOptions {
  team: TeamRepository
  jobs: ExecutionJobRepository
  workerSigningSecret: string
  sessionSecret: string
  webOrigin?: string
  shutdown?: AbortSignal
  gatewayMetrics?: boolean
  githubOAuth?: GitHubOAuthClient
  checkReadiness(): Promise<void>
}

async function rawRequestBody(req: IncomingMessage) {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > MAX_JSON_BODY_BYTES) throw new RequestBodyTooLargeError()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

async function jsonBody(req: IncomingMessage) {
  const raw = (await rawRequestBody(req)).toString('utf8').trim()
  return raw ? JSON.parse(raw) as unknown : undefined
}

/** HTTP boundary for the cloud deployment, including the unparsed signed body and the open SSE socket. */
export function createCloudIngressHandler(options: CloudIngressOptions) {
  const gateway = createHttpGateway(options.webOrigin)
  if (options.gatewayMetrics && options.shutdown) reportGatewayStats(gateway, options.shutdown)
  const checkReadiness = createReadinessProbe(() => options.checkReadiness())
  const resolveWorker = createWorkerPrincipalResolver({ signingSecret: options.workerSigningSecret })
  async function requestPrincipal(req: IncomingMessage): Promise<RequestPrincipal | null> {
    if (req.headers['x-devflow-worker-token'] !== undefined) return null
    if (req.headers.authorization !== undefined) {
      const token = readBearerToken(req.headers)
      const desktop = token && await options.team.resolveDesktopTokenSession(token)
      return desktop ? { session: desktop.session, authentication: { kind: 'desktop_bearer', tokenRecordId: desktop.tokenRecordId } } : null
    }
    const claims = resolveSessionCookie(parseCookieHeader(req.headers.cookie)[SESSION_COOKIE_NAME], options.sessionSecret)
    if (!claims) return null
    const session = await options.team.resolveBrowserSession(claims.authAccountId, claims.organizationId)
    if (!session || (claims.v === 2 && session.organizationId !== claims.organizationId)) return null
    return { session, authentication: { kind: 'session_cookie', tokenRecordId: null } }
  }
  return async (req: IncomingMessage, res: ServerResponse) => {
    const send = (status: number, body: unknown, headers?: Record<string, string | string[]>) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers,
        ...(status === 413 && { connection: 'close' }) })
      res.end(status === 204 ? undefined : JSON.stringify(body))
    }
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const rejected = gateway(req, res, url.pathname)
      if (rejected) { send(rejected.status, { error: rejected.error }, { connection: 'close' }); return }
      const method = req.method ?? ''
      if (Number(req.headers['content-length']) > MAX_JSON_BODY_BYTES) throw new RequestBodyTooLargeError()
      if (method === 'OPTIONS') { send(204, null, createCorsPreflightHeaders()); return }
      if ((method === 'GET' || method === 'HEAD') && url.pathname === '/health') { send(200, { status: 'ok', service: '@ai-devflow/api' }); return }
      if ((method === 'GET' || method === 'HEAD') && url.pathname === '/ready') {
        try { await checkReadiness(); send(200, { status: 'ready', service: '@ai-devflow/api' }) }
        catch { send(503, { status: 'unavailable', service: '@ai-devflow/api' }) }
        return
      }
      if (method === 'POST' && url.pathname === '/api/webhooks/github') {
        const result = await resolveGitHubWebhookRoute({ method, pathname: url.pathname, headers: req.headers, rawBody: await rawRequestBody(req) }, options)
        send(result!.status, result!.body)
        return
      }
      if (url.pathname === '/api/events/stream' && await handleEventStreamRequest(req, res, {
        principal: await requestPrincipal(req), resolvePrincipal: () => requestPrincipal(req), repository: options.team.security, bus: options.bus,
        ...(options.shutdown && {signal: options.shutdown}),
      })) return
      let needsJsonBody = ['POST','PUT','PATCH','DELETE'].includes(method)
      if (needsJsonBody && req.headers.authorization === undefined && Object.hasOwn(parseCookieHeader(req.headers.cookie), SESSION_COOKIE_NAME)) {
        const mediaType = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
        const origin = req.headers.origin, site = req.headers['sec-fetch-site']
        if (site === 'cross-site' || (origin === undefined ? site !== undefined : origin !== options.webOrigin)) {
          send(403, { error: 'forbidden' }); return
        }
        if (mediaType === 'application/json') req.headers['content-type'] = mediaType
        else {
          const allowsEmptyBody = method === 'DELETE' || (method === 'POST' && url.pathname === '/api/auth/logout')
          if (mediaType !== undefined || !allowsEmptyBody || (await rawRequestBody(req)).length !== 0) {
            send(403, { error: 'forbidden' }); return
          }
          needsJsonBody = false
        }
      }
      if (url.pathname === '/api/worker/jobs' || url.pathname.startsWith('/api/worker/jobs/')) {
        const principal = resolveWorker(req.headers) ?? await requestPrincipal(req)
        if (principal && 'session' in principal && (principal.session.source !== 'authenticated' || principal.session.organizationStatus === 'archived')) {
          send(403, { error: 'forbidden' }); return
        }
        const result = await resolveWorkerJobRoute(method, url.pathname, options.jobs, { principal, searchParams: url.searchParams,
          headers: req.headers, budget: createWorkerBudgetAdapter(options.team),
          body: principal && method === 'POST' ? await jsonBody(req) : undefined })
        if (result) {
          if (method === 'POST' && result.status < 300 && (result.status === 201 || url.pathname !== '/api/worker/jobs')) {
            const job = object(object(result.body).job)
            if (isTenantIdentifier(job.orgId) && isTenantIdentifier(job.projectId)) options.bus.publish({
              orgId: job.orgId, projectId: job.projectId, type: 'execution_job.updated', payload: { id: job.id, status: job.status, leaseEpoch: job.leaseEpoch } })
            if (url.pathname === '/api/worker/jobs/reconcile' && principal && 'kind' in principal) {
              const report = object(result.body)
              for (const [ids, status] of [[report.requeuedJobIds, 'queued'], [report.timedOutJobIds, 'failed_timeout']] as const) {
                if (!Array.isArray(ids)) continue
                for (const id of ids) {
                  try {
                    const updated = await options.jobs.getExecutionJob(id)
                    if (updated?.status === status && principal.orgIds.includes(updated.orgId)) options.bus.publish({
                      orgId: updated.orgId, projectId: updated.projectId, type: 'execution_job.updated',
                      payload: { id, status, leaseEpoch: updated.leaseEpoch },
                    })
                  } catch { /* Reconciliation has committed. Continue notifying the other jobs. */ }
                }
              }
            }
          }
          send(result.status, result.body, result.headers)
          return
        }
        send(404, { error: 'not_found' })
        return
      }
      // Team and browser login routes keep their existing authentication and
      // response headers. Cloud ingress owns only the three routes above.
      const controller = new AbortController()
      res.once('close', () => controller.abort())
      const result = await resolveApiRouteRequest({ method, pathname: url.pathname, searchParams: url.searchParams,
        headers: req.headers, signal: controller.signal,
        body: needsJsonBody ? await jsonBody(req) : undefined }, {
        repository: options.team, sessionSecret: options.sessionSecret, secureCookies: true,
        ...(options.webOrigin && { postAuthRedirectUrl: options.webOrigin }), ...(options.githubOAuth && { githubOAuth: options.githubOAuth }),
      })
      if (result) send(result.status, result.body, result.headers)
      else send(404, { error: 'not_found' })
    } catch (error) {
      if (res.headersSent) { res.destroy(); return }
      if (error instanceof RequestBodyTooLargeError) send(413, { error: 'payload_too_large' })
      else if (error instanceof SyntaxError) send(400, { error: 'bad_request' })
      else send(500, { error: 'internal_error' })
    }
  }
}

export function webhookAssignments(raw: string) {
  const entries: unknown = JSON.parse(raw)
  if (!Array.isArray(entries)) throw new Error('Expected webhook assignment array')
  const assignments = new Map<string, WebhookAssignment>()
  const pinned = new Map<string, string>()
  for (const entry of entries) {
    const { repository, repositoryId, installationId, orgId, projectId, actorId } = object(entry)
    if (typeof repository !== 'string' || !/^[a-z0-9_.-]{1,100}\/[a-z0-9_.-]{1,100}$/i.test(repository) ||
        typeof installationId !== 'string' || !/^[1-9]\d{0,19}$/.test(installationId) ||
        !isTenantIdentifier(orgId) || !isTenantIdentifier(projectId) || !isTenantIdentifier(actorId)) throw new Error('Invalid webhook assignment')
    const key = installationId + ':' + repository.toLowerCase()
    if (assignments.has(key)) throw new Error('Ambiguous webhook assignment')
    if (repositoryId !== undefined) {
      if (typeof repositoryId !== 'string' || !/^[1-9]\d{0,19}$/.test(repositoryId) || pinned.has(repositoryId)) throw new Error('Invalid repository ID assignment')
      pinned.set(repositoryId, key)
    }
    assignments.set(key, { orgId, projectId, actorId, ...(repositoryId !== undefined && { repositoryId }) })
  }
  return async (repository: string, installationId: string, repositoryId?: string) => {
    const key = installationId + ':' + repository
    const assignment = assignments.get(key)
    if (!assignment || (assignment.repositoryId && assignment.repositoryId !== repositoryId) ||
        (repositoryId && pinned.has(repositoryId) && pinned.get(repositoryId) !== key)) return null
    return assignment
  }
}

export function cloudIngressSecrets(env: NodeJS.ProcessEnv) {
  function required(name: string) {
    const value = env[name]
    const counts = new Map<string, number>()
    for (const char of value ?? '') counts.set(char, (counts.get(char) ?? 0) + 1)
    if (!value || value !== value.trim() || !isPilotAgentCredentialKey(value) || /devflow-dev-session-secret/i.test(value) ||
        counts.size < 8 || [...counts.values()].some(n => n > value.length / 2) || /^(.+)\1+$/.test(value))
      throw new Error(name + ' requires a strong, independent secret')
    return value
  }
  const sessionSecret = required('DEVFLOW_SESSION_SECRET'), workerSigningSecret = required('DEVFLOW_WORKER_SIGNING_SECRET')
  const credentialKey = required('DEVFLOW_AGENT_CREDENTIAL_KEY')
  if (new Set([sessionSecret, workerSigningSecret, credentialKey]).size !== 3) throw new Error('Cloud API secrets must be independent')
  return { sessionSecret, workerSigningSecret }
}

export function drainCloudIngress(server: Server, streams: AbortController, graceMs = 5000) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => server.closeAllConnections(), graceMs)
    timer.unref()
    server.close(error => { clearTimeout(timer); if (error) reject(error); else resolve() })
    streams.abort()
    server.closeIdleConnections()
  })
}

async function cloudIngressCli() {
  const config = resolveTeamDbConfig()
  if (!config) throw new Error('Cloud API requires Postgres')
  const { createPostgresPoolClient } = await import('../db/postgres-client')
  const db = createPostgresPoolClient(config)
  try {
    if (process.argv[2] === 'migrate') {
      const { runTeamMigrations, readTeamMigrationCatalog } = await import('../db/migrate')
      const migrations = await readTeamMigrationCatalog()
      if (!migrations.some(m => m.version === 35)) migrations.push({ version: 35, name: '0035_ingress_webhooks',
        sql: await readFile(new URL('../db/migrations/0035_ingress_webhooks.sql', import.meta.url), 'utf8') })
      const result = await runTeamMigrations(db, migrations)
      console.info('Cloud schema version', result.schemaVersion)
      await db.close()
      return
    }
    const { workerSigningSecret, sessionSecret } = cloudIngressSecrets(process.env)
    const streams = new AbortController()
    const { createPostgresTeamRepository } = await import('../repositories/postgres-team-repository')
    const { PostgresExecutionJobRepository } = await import('../repositories/postgres-execution-job-repository')
    const githubOAuth = createGitHubOAuthClient.fromEnv()
    const handler = createCloudIngressHandler({ team: createPostgresTeamRepository(db), jobs: new PostgresExecutionJobRepository(db),
      ...(githubOAuth && { githubOAuth }),
      gatewayMetrics: process.env.DEVFLOW_GATEWAY_METRICS === '1',
      workerSigningSecret, sessionSecret, shutdown: streams.signal, ...(process.env.DEVFLOW_WEB_APP_URL && { webOrigin: new URL(process.env.DEVFLOW_WEB_APP_URL).origin }),
      signingSecret: process.env.DEVFLOW_GITHUB_WEBHOOK_SECRET ?? '', deliveries: new PostgresGitHubDeliveryStore(db), bus: new TenantEventBus(),
      resolveAssignment: webhookAssignments(process.env.DEVFLOW_GITHUB_WEBHOOK_ASSIGNMENTS ?? '[]'),
      async checkReadiness() {
        const [ready] = await db.query("SELECT 1 FROM team_schema_migrations WHERE version=35 AND name='0035_ingress_webhooks'")
        if (!ready) throw new Error('Cloud schema unavailable')
      } })
    const server = createServer({ ...ingressOptions, cert: await readFile(process.env.DEVFLOW_TLS_CERT ?? '/tls/public/api.crt'),
      key: await readFile(process.env.DEVFLOW_TLS_KEY ?? '/tls/private/api.key') }, handler)
    server.on('error', () => { process.exitCode = 1; void db.close() })
    server.listen(Number(process.env.PORT ?? 4310), process.env.HOST ?? '0.0.0.0')
    let closing: Promise<void> | undefined
    const close = () => {
      closing ??= drainCloudIngress(server, streams).finally(() => db.close()).catch(() => { process.exitCode = 1 }).finally(() => {
        process.off('SIGINT', close)
        process.off('SIGTERM', close)
      })
    }
    process.on('SIGINT', close)
    process.on('SIGTERM', close)
  } catch (error) { await db.close(); throw error }
}

// The release build bundles this module into server.js, which has its own CLI.
if (process.argv[1] && basename(process.argv[1]) === 'github-webhook-routes.ts' && import.meta.url === pathToFileURL(process.argv[1]).href) await cloudIngressCli()

