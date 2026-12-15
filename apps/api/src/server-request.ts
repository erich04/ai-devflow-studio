import type { IncomingHttpHeaders } from 'node:http'
import { isTenantIdentifier } from '@ai-devflow/shared'
import { readBearerToken, resolveRequestSession } from './auth/session'
import type { RequestPrincipal } from './auth/request-auth'
import {
  parseCookieHeader,
  resolveSessionCookie,
  SESSION_COOKIE_NAME,
} from './auth/session-cookie'
import type { GitHubOAuthClient } from './auth/github-oauth'
import {
  GitHubDeliveryServiceError,
  type GitHubDeliveryService,
} from './github-delivery-service'
import type { ExecutionJobRepository } from './repositories/execution-job-repository'
import type { TeamRepository } from './repositories/team-repository'
import { resolveGitHubDeliveryRoute } from './routes/github-delivery-routes'
import { runCollaborationRoute } from './routes/run-collaboration'
import type { TenantEventBus } from './routes/event-stream-routes'
import { resolveTeamRoute, type ApiRouteResult } from './routes/team-routes'
import { resolveOrganizationRoute } from './routes/organization-routes'
import { createWorkerBudgetAdapter, resolveWorkerJobRoute, type WorkerPrincipal } from './routes/worker-job-routes'

export type ApiRouteRequest = {
  signal?: AbortSignal

  method: string
  pathname: string
  headers: IncomingHttpHeaders
  body?: unknown
  searchParams?: URLSearchParams
}

export type ApiRouteRequestOptions = {
  repository: TeamRepository
  executionJobRepository?: ExecutionJobRepository
  eventBus?: TenantEventBus
  resolveWorkerPrincipal?: (
    bearerToken: string,
  ) => Promise<WorkerPrincipal | null> | WorkerPrincipal | null
  sessionSecret: string
  devAuthEnabled?: boolean
  githubOAuth?: GitHubOAuthClient
  githubDeliveryService?: GitHubDeliveryService
  localAuthEnabled?: boolean
  postAuthRedirectUrl?: string
  secureCookies?: boolean
  multiOrganizationEnabled?: boolean
}

export function createCorsPreflightHeaders(): Record<string, string> {
  return {
    'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'access-control-allow-headers': 'authorization,content-type,x-devflow-diagnostic-id,x-devflow-trace-id',
    'access-control-expose-headers': 'x-devflow-diagnostic-id,x-devflow-trace-id',
  }
}

export function createInternalErrorResponse(_error?: unknown): ApiRouteResult {
  return {
    status: 500,
    body: {
      error: 'internal_error',
      message: 'Unexpected API error',
    },
  }
}

function authenticationUnavailable(): ApiRouteResult {
  return {
    status: 503,
    body: {
      error: 'service_unavailable',
      message: 'Authentication service is temporarily unavailable',
    },
  }
}

function hasHeader(headers: IncomingHttpHeaders, name: string): boolean {
  return Object.keys(headers).some((headerName) => headerName.toLowerCase() === name)
}

function singleHeaderValue(headers: IncomingHttpHeaders, name: string): string | null {
  const matches = Object.keys(headers).filter((headerName) => headerName.toLowerCase() === name)
  if (matches.length !== 1) return null
  const value = headers[matches[0]!]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export async function resolveHttpRequestPrincipal(
  headers: IncomingHttpHeaders,
  options: Pick<ApiRouteRequestOptions, 'repository' | 'sessionSecret' | 'devAuthEnabled'>,
): Promise<
  | { ok: true; principal: RequestPrincipal | null }
  | { ok: false; response: ApiRouteResult }
> {
  if (hasHeader(headers, 'x-devflow-worker-token')) {
    return { ok: true, principal: null }
  }
  const cookies = parseCookieHeader(headers.cookie)
  if (hasHeader(headers, 'authorization')) {
    const bearerToken = readBearerToken(headers)
    if (!bearerToken) return { ok: true, principal: null }
    try {
      const resolved = await options.repository.resolveDesktopTokenSession(bearerToken)
      return {
        ok: true,
        principal: resolved
          ? {
              session: resolved.session,
              authentication: {
                kind: 'desktop_bearer',
                tokenRecordId: resolved.tokenRecordId,
              },
            }
          : null,
      }
    } catch {
      return { ok: false, response: authenticationUnavailable() }
    }
  }
  if (Object.prototype.hasOwnProperty.call(cookies, SESSION_COOKIE_NAME)) {
    const claims = resolveSessionCookie(cookies[SESSION_COOKIE_NAME], options.sessionSecret)
    if (!claims) return { ok: true, principal: null }
    try {
      const session = claims.v === 2
        ? await options.repository.resolveBrowserSession(claims.authAccountId, claims.organizationId)
        : await options.repository.resolveBrowserSession(claims.authAccountId)
      return {
        ok: true,
        principal: session && (claims.v === 1 || session.organizationId === claims.organizationId)
          ? {
              session,
              authentication: { kind: 'session_cookie', tokenRecordId: null },
            }
          : null,
      }
    } catch {
      return { ok: false, response: authenticationUnavailable() }
    }
  }
  const session = resolveRequestSession(headers, {
    devAuthEnabled: options.devAuthEnabled === true,
  })
  return {
    ok: true,
    principal: session
      ? {
          session,
          authentication: { kind: 'development_header', tokenRecordId: null },
        }
      : null,
  }
}

async function publishWorkerJobUpdates(input: {
  pathname: string
  result: { status: number; body: unknown }
  workerPrincipal: WorkerPrincipal | null
  executionJobRepository: ExecutionJobRepository
  eventBus: TenantEventBus
}): Promise<void> {
  const { pathname, result, workerPrincipal, executionJobRepository, eventBus } = input
  const body = asRecord(result.body)
  const job = asRecord(body.job)
  if (isTenantIdentifier(job.orgId) && isTenantIdentifier(job.projectId)) {
    try {
      eventBus.publish({
        orgId: job.orgId,
        projectId: job.projectId,
        type: 'execution_job.updated',
        payload: { id: job.id, status: job.status, leaseEpoch: job.leaseEpoch },
      })
    } catch {
      // Job mutation has committed; ignore event bus fanout failures.
    }
  }
  if (pathname === '/api/worker/jobs/reconcile' && workerPrincipal) {
    for (const [ids, status] of [
      [body.requeuedJobIds, 'queued'],
      [body.timedOutJobIds, 'failed_timeout'],
    ] as const) {
      if (!Array.isArray(ids)) continue
      for (const id of ids) {
        if (typeof id !== 'string') continue
        try {
          const updated = await executionJobRepository.getExecutionJob(id)
          if (
            updated?.status === status &&
            workerPrincipal.orgIds.includes(updated.orgId) &&
            isTenantIdentifier(updated.orgId) &&
            isTenantIdentifier(updated.projectId)
          ) {
            eventBus.publish({
              orgId: updated.orgId,
              projectId: updated.projectId,
              type: 'execution_job.updated',
              payload: { id, status, leaseEpoch: updated.leaseEpoch },
            })
          }
        } catch {
          // Reconciliation has committed; continue notifying remaining jobs.
        }
      }
    }
  }
}

function unavailableGitHubDelivery(
  phase: GitHubDeliveryServiceError['phase'],
): never {
  throw new GitHubDeliveryServiceError({
    code: 'github_delivery_unavailable',
    retryable: true,
    phase,
  })
}

const unavailableGitHubDeliveryService: GitHubDeliveryService = {
  async configureRepositoryBinding() {
    return unavailableGitHubDelivery('binding')
  },
  async issueCredentialGrant() {
    return unavailableGitHubDelivery('credential')
  },
  async verifyBranchPublication() {
    return unavailableGitHubDelivery('publication')
  },
  async adoptVerifiedBranchPublication() {
    return unavailableGitHubDelivery('publication')
  },
  async createDraftPullRequest() {
    return unavailableGitHubDelivery('pull_request')
  },
}

class WorkerQueueUnavailableError extends Error {
  constructor() {
    super('Worker execution job queue is not configured')
  }
}

function isWorkerJobPath(pathname: string): boolean {
  return pathname === '/api/worker/jobs' || pathname.startsWith('/api/worker/jobs/')
}

function unavailableWorkerQueue(): never {
  throw new WorkerQueueUnavailableError()
}

const unavailableExecutionJobRepository: ExecutionJobRepository = {
  async listExecutionJobs() {
    return unavailableWorkerQueue()
  },
  async enqueueExecutionJob() {
    return unavailableWorkerQueue()
  },
  async claimNextExecutionJob() {
    return unavailableWorkerQueue()
  },
  async heartbeatExecutionJob() {
    return unavailableWorkerQueue()
  },
  async completeExecutionJob() {
    return unavailableWorkerQueue()
  },
  async failExecutionJob() {
    return unavailableWorkerQueue()
  },
  async reconcileExpiredLeases() {
    return unavailableWorkerQueue()
  },
  async getExecutionJob() {
    return unavailableWorkerQueue()
  },
  async listExecutionJobEvents() {
    return unavailableWorkerQueue()
  },
}

export async function resolveApiRouteRequest(
  request: ApiRouteRequest,
  options: ApiRouteRequestOptions,
): Promise<ApiRouteResult | null> {
  const cookies = parseCookieHeader(request.headers.cookie)
  const bearerToken = readBearerToken(request.headers)
  const hasAuthHeader = hasHeader(request.headers, 'authorization')
  const hasWorkerTokenHeader = hasHeader(request.headers, 'x-devflow-worker-token')
  let principal: RequestPrincipal | null = null
  let workerPrincipal: WorkerPrincipal | null = null
  if (hasAuthHeader && hasWorkerTokenHeader) {
    principal = null
    workerPrincipal = null
  } else if (hasWorkerTokenHeader) {
    const workerToken = singleHeaderValue(request.headers, 'x-devflow-worker-token')
    if (workerToken && isWorkerJobPath(request.pathname) && options.resolveWorkerPrincipal) {
      try {
        workerPrincipal = await options.resolveWorkerPrincipal(workerToken)
      } catch {
        return authenticationUnavailable()
      }
    }
  } else if (hasAuthHeader) {
    if (!bearerToken) {
      principal = null
    } else {
      if (isWorkerJobPath(request.pathname) && options.resolveWorkerPrincipal) {
        try {
          workerPrincipal = await options.resolveWorkerPrincipal(bearerToken)
        } catch {
          return authenticationUnavailable()
        }
      }
      if (!workerPrincipal) {
        const resolved = await resolveHttpRequestPrincipal(request.headers, options)
        if (!resolved.ok) return resolved.response
        principal = resolved.principal
      }
    }
  } else {
    const resolved = await resolveHttpRequestPrincipal(request.headers, options)
    if (!resolved.ok) return resolved.response
    principal = resolved.principal
  }

  if ((request.pathname === '/api/organizations' || request.pathname.startsWith('/api/organizations/')) && request.method !== 'GET') {
    const mediaType = String(request.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase()
    if (mediaType !== 'application/json') return { status: 415, body: { message: 'Organization mutations require application/json' } }
    const origin = request.headers.origin
    const expectedOrigin = options.postAuthRedirectUrl ? new URL(options.postAuthRedirectUrl).origin : null
    if ((origin !== undefined && origin !== expectedOrigin) || (origin === undefined && request.headers['sec-fetch-site'] !== undefined)) {
      return { status: 403, body: { message: 'Organization mutation origin was rejected' } }
    }
  }

  const organizationResult = await resolveOrganizationRoute({
    ...request, principal, repository: options.repository,
    enabled: options.multiOrganizationEnabled === true,
    sessionSecret: options.sessionSecret, secureCookies: options.secureCookies === true,
  })
  if (organizationResult) return organizationResult

  if (principal?.session.source === 'authenticated' && principal.session.organizationStatus === 'archived' && !request.pathname.startsWith('/api/auth/')) {
    return { status: 403, body: { error: 'organization_archived', message: 'This organization is archived. Restore it in organization settings.' } }
  }

  if (
    isWorkerJobPath(request.pathname) &&
    request.method !== 'GET' &&
    !workerPrincipal &&
    principal?.authentication.kind === 'session_cookie'
  ) {
    const origin = request.headers.origin
    const expectedOrigin = options.postAuthRedirectUrl ? new URL(options.postAuthRedirectUrl).origin : null
    if (
      (origin !== undefined && origin !== expectedOrigin) ||
      (origin === undefined && request.headers['sec-fetch-site'] !== undefined)
    ) {
      return { status: 403, body: { error: 'forbidden', message: 'Worker job mutation origin was rejected' } }
    }
  }

  if (isWorkerJobPath(request.pathname)) {
    try {
      const workerJobRepository =
        options.executionJobRepository ?? unavailableExecutionJobRepository
      const workerJobResult = await resolveWorkerJobRoute(
        request.method,
        request.pathname,
        workerJobRepository,
        {
          body: request.body,
          headers: request.headers,
          budget: createWorkerBudgetAdapter(options.repository),
          ...(request.searchParams ? { searchParams: request.searchParams } : {}),
          principal: workerPrincipal ?? principal,
        },
      )
      if (workerJobResult) {
        if (
          options.eventBus &&
          request.method === 'POST' &&
          workerJobResult.status < 300 &&
          (workerJobResult.status === 201 || request.pathname !== '/api/worker/jobs')
        ) {
          await publishWorkerJobUpdates({
            pathname: request.pathname,
            result: workerJobResult,
            workerPrincipal,
            executionJobRepository: workerJobRepository,
            eventBus: options.eventBus,
          })
        }
        return workerJobResult
      }
    } catch (error) {
      if (error instanceof WorkerQueueUnavailableError) {
        return {
          status: 503,
          body: {
            error: 'service_unavailable',
            message: 'Worker execution job queue is not configured',
          },
        }
      }
      throw error
    }
  }

  const collaboration = await runCollaborationRoute(request, options, principal)
  if (collaboration) return collaboration

  const githubDeliveryResult = await resolveGitHubDeliveryRoute(
    request.method,
    request.pathname,
    options.repository,
    options.githubDeliveryService ?? unavailableGitHubDeliveryService,
    {
      body: request.body,
      principal,
    },
  )
  if (githubDeliveryResult) return githubDeliveryResult

  return resolveTeamRoute(request.method, request.pathname, options.repository, {
    ...(request.signal ? { signal: request.signal } : {}),
    auth: {
      sessionSecret: options.sessionSecret,
      secureCookies: options.secureCookies === true,
    },
    body: request.body,
    cookies,
    principal,
    session: principal?.session ?? null,
    searchParams: request.searchParams ?? new URLSearchParams(),
    ...(options.githubOAuth ? { githubOAuth: options.githubOAuth } : {}),
    ...(options.postAuthRedirectUrl
      ? { postAuthRedirectUrl: options.postAuthRedirectUrl }
      : {}),
    ...(options.postAuthRedirectUrl
      ? {
          localAuth: {
            enabled: options.localAuthEnabled === true,
            webAppUrl: options.postAuthRedirectUrl,
            ...(typeof request.headers['content-type'] === 'string'
              ? { requestContentType: request.headers['content-type'] }
              : {}),
            ...(typeof request.headers.host === 'string'
              ? { requestHost: request.headers.host }
              : {}),
            ...(typeof request.headers.origin === 'string'
              ? { requestOrigin: request.headers.origin }
              : {}),
          },
        }
      : {}),
  })
}
