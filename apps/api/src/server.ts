import { createServer, type Server, type ServerResponse } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDiagnosticLog } from '@ai-devflow/shared/node/diagnostic-log'
import { createHttpGateway, createReadinessProbe, ingressOptions, reportGatewayStats } from './http-gateway'
import { DIAGNOSTIC_HEADER, type DiagnosticRecord } from '@ai-devflow/shared'
import { createBufferedApiDiagnostics, withApiDiagnostics } from './api-diagnostics'
import { createGitHubOAuthClient, type GitHubOAuthClient } from './auth/github-oauth'
import { createWorkerPrincipalResolver } from './auth/worker-auth'
import { createGitHubAppClientFromEnv } from './github-app-auth'
import {
  createGitHubDeliveryService,
  type GitHubDeliveryService,
} from './github-delivery-service'
import { resolveServerRuntimeConfig } from './server-config'
import { createTeamRepositoryRuntime } from './repositories/repository-runtime'
import type { ExecutionJobRepository } from './repositories/execution-job-repository'
import type { TeamRepository } from './repositories/team-repository'
import { handleEventStreamRequest, TenantEventBus } from './routes/event-stream-routes'
import {
  resolveGitHubWebhookRoute,
  webhookAssignments,
  type GitHubWebhookOptions,
} from './routes/github-webhook-routes'
import {
  createCorsPreflightHeaders,
  resolveApiRouteRequest,
  resolveHttpRequestPrincipal,
  type ApiRouteRequestOptions,
} from './server-request'
import {
  readBoundedJsonBody,
  readBoundedRawBody,
  RequestBodyTooLargeError,
} from './http-json-body'

export type TeamApiServerOptions = {
  repository: TeamRepository
  executionJobRepository?: ExecutionJobRepository
  checkReadiness?: () => Promise<void>
  diagnosticLog?: {
    append(record: DiagnosticRecord): Promise<void>
  }
  sessionSecret: string
  devAuthEnabled?: boolean
  localAuthEnabled?: boolean
  multiOrganizationEnabled?: boolean
  webAppUrl?: string
  secureCookies?: boolean
  githubOAuth?: GitHubOAuthClient
  githubDeliveryService?: GitHubDeliveryService
  workerSigningSecret?: string | Buffer
  resolveWorkerPrincipal?: ApiRouteRequestOptions['resolveWorkerPrincipal']
  eventBus?: TenantEventBus
  eventStreamKeepaliveMs?: number
  githubWebhook?: Omit<GitHubWebhookOptions, 'bus'> & { bus?: TenantEventBus }
  shutdownSignal?: AbortSignal
  gatewayMetrics?: boolean
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string | string[]> = {},
) {
  if (response.destroyed || response.writableEnded) return
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    ...headers,
  })
  if (status === 204) {
    response.end()
    return
  }

  response.end(JSON.stringify(body, null, 2))
}

const noopDiagnosticLog = {
  async append(_record: DiagnosticRecord): Promise<void> {
    return undefined
  },
}

function validateWorkerSigningSecret(secret: string | Buffer): string | Buffer {
  if ((typeof secret === 'string' && !secret.trim()) || Buffer.byteLength(secret) < 32) {
    throw new Error('DEVFLOW_WORKER_SIGNING_SECRET must be at least 32 bytes.')
  }
  return secret
}

export function createTeamApiServer(options: TeamApiServerOptions): Server {
  const gateway = createHttpGateway(options.webAppUrl)
  if (options.gatewayMetrics && options.shutdownSignal) reportGatewayStats(gateway, options.shutdownSignal)
  const eventBus = options.eventBus ?? new TenantEventBus()
  const diagnosticLog = options.diagnosticLog ?? noopDiagnosticLog
  const checkReadiness = createReadinessProbe(options.checkReadiness ?? (async () => undefined))
  const workerSigningSecret =
    options.workerSigningSecret !== undefined
      ? validateWorkerSigningSecret(options.workerSigningSecret)
      : undefined
  const resolveWorkerPrincipal =
    options.resolveWorkerPrincipal ??
    (workerSigningSecret
      ? createWorkerPrincipalResolver({ signingSecret: workerSigningSecret })
      : undefined)
  const activeRequests = new Set<AbortController>()
  const streams = new AbortController()

  const abortAll = () => {
    streams.abort()
    for (const controller of activeRequests) controller.abort()
  }
  if (options.shutdownSignal) {
    if (options.shutdownSignal.aborted) {
      abortAll()
    } else {
      options.shutdownSignal.addEventListener('abort', abortAll, { once: true })
    }
  }

  const server = createServer(ingressOptions, async (request, response) => {
    const controller = new AbortController()
    activeRequests.add(controller)
    response.once('close', () => {
      if (!response.writableEnded) controller.abort()
      activeRequests.delete(controller)
    })
    let url: URL
    try {
      url = new URL(request.url ?? '/', 'http://localhost')
    } catch {
      sendJson(response, 400, {
        error: 'bad_request',
        message: 'Invalid request URL',
      })
      return
    }

    const rejected = gateway(request, response, url.pathname)
    if (rejected) {
      sendJson(response, rejected.status, { error: rejected.error }, { connection: 'close' })
      return
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204, createCorsPreflightHeaders())
      response.end()
      return
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/health') {
      sendJson(response, 200, {
        status: 'ok',
        service: '@ai-devflow/api',
        timestamp: new Date().toISOString(),
      })
      return
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/ready') {
      try {
        await checkReadiness()
        sendJson(response, 200, {
          status: 'ready',
          service: '@ai-devflow/api',
        })
      } catch {
        sendJson(response, 503, {
          status: 'unavailable',
          service: '@ai-devflow/api',
        })
      }
      return
    }

    if (request.method === 'GET' && url.pathname === '/api/events/stream') {
      const authOptions = {
        repository: options.repository,
        sessionSecret: options.sessionSecret,
        ...(options.devAuthEnabled !== undefined
          ? { devAuthEnabled: options.devAuthEnabled }
          : {}),
      }
      try {
        const resolved = await resolveHttpRequestPrincipal(request.headers, authOptions)
        if (!resolved.ok) {
          sendJson(
            response,
            resolved.response.status,
            resolved.response.body,
            resolved.response.headers,
          )
          return
        }
        await handleEventStreamRequest(request, response, {
          principal: resolved.principal,
          resolvePrincipal: async () => {
            const next = await resolveHttpRequestPrincipal(request.headers, authOptions)
            if (!next.ok) throw new Error('Authentication service unavailable')
            return next.principal
          },
          repository: options.repository.security,
          bus: eventBus,
          signal: streams.signal,
          ...(options.eventStreamKeepaliveMs !== undefined
            ? { keepaliveMs: options.eventStreamKeepaliveMs }
            : {}),
        })
      } catch {
        if (!response.headersSent) {
          sendJson(response, 500, {
            error: 'internal_error',
            message: 'Unexpected API error',
          })
        } else {
          response.destroy()
        }
      }
      return
    }

    if (
      request.method === 'POST' &&
      url.pathname === '/api/webhooks/github' &&
      options.githubWebhook
    ) {
      const githubWebhook = options.githubWebhook
      const route = await withApiDiagnostics({
        id: request.headers[DIAGNOSTIC_HEADER],
        pathname: url.pathname,
        method: request.method,
        record: diagnosticLog.append,
        run: async () => {
          let rawBody: Buffer
          try {
            rawBody = await readBoundedRawBody(request)
          } catch (error) {
            return error instanceof RequestBodyTooLargeError
              ? {
                  status: 413,
                  headers: { connection: 'close' },
                  body: {
                    error: 'payload_too_large',
                    message: 'Request body exceeds the maximum allowed size',
                  },
                }
              : {
                  status: 400,
                  body: { error: 'bad_request', message: 'Invalid request body' },
                }
          }
          return resolveGitHubWebhookRoute(
            {
              method: 'POST',
              pathname: url.pathname,
              headers: request.headers,
              rawBody,
            },
            {
              ...githubWebhook,
              bus: githubWebhook.bus ?? eventBus,
            },
          )
        },
      })
      sendJson(response, route.status, route.body, route.headers)
      return
    }

    const route = await withApiDiagnostics({
      id: request.headers[DIAGNOSTIC_HEADER],
      pathname: url.pathname,
      method: request.method ?? 'GET',
      record: diagnosticLog.append,
      run: async () => {
        let requestBody: unknown
        if (request.method === 'POST' || request.method === 'PUT' || request.method === 'PATCH') {
          try {
            // Empty form posts start local sign-in. The GitHub webhook uses its raw-body route above.
            const mediaType = request.headers['content-type']?.split(';')[0]?.trim().toLowerCase()
            const hasBody = request.headers['transfer-encoding'] || Number(request.headers['content-length']) > 0
            if (hasBody && mediaType !== 'application/json' && url.pathname !== '/api/auth/local/start') {
              return { status: 415, body: { error: 'unsupported_media_type' } }
            }
            requestBody = await readBoundedJsonBody(request)
          } catch (error) {
            return error instanceof RequestBodyTooLargeError
              ? {
                  status: 413,
                  headers: { connection: 'close' },
                  body: {
                    error: 'payload_too_large',
                    message: 'JSON request body exceeds the maximum allowed size',
                  },
                }
              : { status: 400, body: { error: 'bad_request', message: 'Invalid JSON body' } }
          }
        }
        return resolveApiRouteRequest(
          {
            method: request.method ?? 'GET',
            pathname: url.pathname,
            headers: request.headers,
            body: requestBody,
            searchParams: url.searchParams,
            signal: controller.signal,
          },
          {
            repository: options.repository,
            ...(options.executionJobRepository
              ? { executionJobRepository: options.executionJobRepository }
              : {}),
            ...(resolveWorkerPrincipal ? { resolveWorkerPrincipal } : {}),
            eventBus,
            sessionSecret: options.sessionSecret,
            ...(options.devAuthEnabled !== undefined
              ? { devAuthEnabled: options.devAuthEnabled }
              : {}),
            ...(options.localAuthEnabled !== undefined
              ? { localAuthEnabled: options.localAuthEnabled }
              : {}),
            ...(options.multiOrganizationEnabled !== undefined
              ? { multiOrganizationEnabled: options.multiOrganizationEnabled }
              : {}),
            ...(options.webAppUrl ? { postAuthRedirectUrl: options.webAppUrl } : {}),
            ...(options.secureCookies !== undefined
              ? { secureCookies: options.secureCookies }
              : {}),
            ...(options.githubOAuth ? { githubOAuth: options.githubOAuth } : {}),
            ...(options.githubDeliveryService
              ? { githubDeliveryService: options.githubDeliveryService }
              : {}),
          },
        )
      },
    })
    sendJson(response, route.status, route.body, route.headers)
  })

  const originalClose = server.close.bind(server)
  server.close = ((callback?: (err?: Error) => void) => {
    const result = callback ? originalClose(callback) : originalClose()
    streams.abort()
    server.closeIdleConnections()
    return result
  }) as typeof server.close

  server.once('close', () => {
    streams.abort()
    options.shutdownSignal?.removeEventListener('abort', abortAll)
  })

  return server
}

export async function startTeamApiServer(): Promise<void> {
  const {
    devAuthEnabled,
    host,
    localAuthEnabled,
    multiOrganizationEnabled,
    port,
    secureCookies,
    sessionSecret,
    webAppUrl,
  } = resolveServerRuntimeConfig()
  const rawWorkerSigningSecret = process.env['DEVFLOW_WORKER_SIGNING_SECRET']
  const workerSigningSecret =
    rawWorkerSigningSecret !== undefined && rawWorkerSigningSecret.length > 0
      ? validateWorkerSigningSecret(rawWorkerSigningSecret)
      : undefined
  const repositoryRuntime = await createTeamRepositoryRuntime()
  const repository = repositoryRuntime.repository
  const diagnosticLog = createBufferedApiDiagnostics(createDiagnosticLog(
    process.env['DEVFLOW_API_DIAGNOSTICS_PATH'] ?? path.resolve('data/api-diagnostics.json'),
  ))
  const githubOAuth = createGitHubOAuthClient.fromEnv()
  const githubAppClient = createGitHubAppClientFromEnv({
    env: process.env,
    fetcher: fetch,
    clock: () => new Date(),
  })
  const githubDeliveryService = githubAppClient
    ? createGitHubDeliveryService({
        repository,
        client: githubAppClient,
        clock: () => new Date(),
      })
    : undefined
  const githubWebhookSecret = process.env['DEVFLOW_GITHUB_WEBHOOK_SECRET']?.trim() || undefined
  const githubWebhook = githubWebhookSecret
    ? (() => {
        if (!repositoryRuntime.githubWebhookDeliveries) {
          throw new Error(
            'DEVFLOW_GITHUB_WEBHOOK_SECRET requires a Postgres repository runtime.',
          )
        }
        return {
          signingSecret: githubWebhookSecret,
          resolveAssignment: webhookAssignments(
            process.env['DEVFLOW_GITHUB_WEBHOOK_ASSIGNMENTS'] ?? '[]',
          ),
          deliveries: repositoryRuntime.githubWebhookDeliveries,
        }
      })()
    : undefined
  const shutdown = new AbortController()
  const server = createTeamApiServer({
    repository,
    executionJobRepository: repositoryRuntime.executionJobRepository,
    checkReadiness: () => repositoryRuntime.checkReadiness(),
    diagnosticLog,
    sessionSecret,
    devAuthEnabled,
    localAuthEnabled,
    multiOrganizationEnabled,
    webAppUrl,
    secureCookies,
    ...(githubOAuth ? { githubOAuth } : {}),
    ...(githubDeliveryService ? { githubDeliveryService } : {}),
    ...(workerSigningSecret ? { workerSigningSecret } : {}),
    ...(githubWebhook ? { githubWebhook } : {}),
    gatewayMetrics: process.env.DEVFLOW_GATEWAY_METRICS === '1',
    shutdownSignal: shutdown.signal,
  })

  server.listen(port, host, () => {
    console.log(`AI DevFlow API listening on http://${host}:${port}`)
  })

  process.once('SIGTERM', () => {
    shutdown.abort()
    server.close(async () => {
      await diagnosticLog.flush()
      await repositoryRuntime.close()
      process.exit(0)
    })
  })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await startTeamApiServer()
}
