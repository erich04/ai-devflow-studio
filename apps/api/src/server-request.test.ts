import { describe, expect, it, vi } from 'vitest'
import { digestExecutionJson, type AuthenticatedSession, type ExecutionJob, type WorkRequest } from '@ai-devflow/shared'
import { createSessionCookie } from './auth/session-cookie'
import { createWorkerPrincipalResolver, mintWorkerToken } from './auth/worker-auth'
import { SeedExecutionJobRepository } from './repositories/seed-execution-job-repository'
import { createSeedTeamRepository } from './repositories/team-repository'
import { TenantEventBus, type TenantEvent } from './routes/event-stream-routes'
import type {
  WorkRequestMutationResult,
  WorkRequestRepository,
} from './repositories/work-request-contract'
import {
  createCorsPreflightHeaders,
  createInternalErrorResponse,
  resolveApiRouteRequest,
} from './server-request'

const projectMemberSession: AuthenticatedSession = {
  source: 'authenticated',
  organizationId: 'org-demo',
  userId: 'u-api-member',
  role: 'member',
  authAccountId: 'acct-api-member',
  projectMemberships: [
    { projectId: 'p-payments', userId: 'u-api-member', role: 'member' },
  ],
}

const projectLeadSession: AuthenticatedSession = {
  source: 'authenticated',
  organizationId: 'org-demo',
  userId: 'u-api-lead',
  role: 'lead',
  authAccountId: 'acct-api-lead',
  projectMemberships: [
    { projectId: 'p-payments', userId: 'u-api-lead', role: 'lead' },
  ],
}

const projectOwnerSession: AuthenticatedSession = {
  source: 'authenticated',
  organizationId: 'org-demo',
  userId: 'u-api-owner',
  role: 'owner',
  authAccountId: 'acct-api-owner',
  projectMemberships: [],
}

const authenticatedWithoutProject: AuthenticatedSession = {
  source: 'authenticated',
  organizationId: 'org-demo',
  userId: 'u-api-outsider',
  role: 'member',
  authAccountId: 'acct-api-outsider',
  projectMemberships: [],
}

function runSummary(runId: string) {
  return {
    kind: 'run' as const,
    runId,
    version: 1,
    projectId: 'p-payments',
    title: 'Authenticated sync',
    status: 'testing' as const,
    currentNodeId: 'node-test',
    currentNode: {
      id: 'node-test',
      stage: 'test' as const,
      kind: 'test' as const,
      status: 'running' as const,
    },
    branchName: 'ai/authenticated-sync',
    updatedAt: '2026-07-31T12:00:00.000Z',
  }
}

const openWorkRequest: WorkRequest = {
  id: 'wr-api-rollout',
  organizationId: 'org-demo',
  projectId: 'p-payments',
  title: 'Prepare rollout',
  request: 'Keep the deployment reversible.',
  version: 1,
  status: 'open',
  createdByUserId: projectMemberSession.userId,
  claim: null,
  expiresAt: null,
  createdAt: '2026-08-01T12:00:00.000Z',
  updatedAt: '2026-08-01T12:00:00.000Z',
}

const claimedWorkRequest: WorkRequest = {
  ...openWorkRequest,
  version: 2,
  status: 'claim_pending',
  claim: {
    runId: 'run-api-rollout',
    claimedAt: '2026-08-01T12:01:00.000Z',
    materializedAt: null,
  },
  updatedAt: '2026-08-01T12:01:00.000Z',
}

function createHttpFixture() {
  const repository = createSeedTeamRepository()
  const registered = [projectMemberSession, projectLeadSession, projectOwnerSession, authenticatedWithoutProject]
  repository.security.activeMember = async ({ session }) => registered.find(m => m.organizationId === session.organizationId && m.userId === session.userId) ?? null
  repository.security.desktopCredential = async (org, actor, id) =>
    org === 'org-demo' && [projectMemberSession.userId, projectLeadSession.userId].includes(actor) &&
    ['desktop-token-valid', 'desktop-token-record-api', 'desktop-token-record-gate', 'desktop-token-payments-only'].includes(id)
      ? { projectId: 'p-payments', role: actor === projectLeadSession.userId ? 'lead' : 'member' } : null
  const resourceScope = repository.security.resourceScope
  repository.security.resourceScope = async (org, kind, id) => kind === 'work' && org === openWorkRequest.organizationId && id === openWorkRequest.id
    ? { orgId: org, projectId: openWorkRequest.projectId } : resourceScope(org, kind, id)
  return repository
}

function createWorkRequestAwareRepository() {
  const workRequests: WorkRequestRepository = {
    listWorkRequests: vi.fn(async () => [openWorkRequest]),
    createWorkRequest: vi.fn(async () =>
      ({
        ok: true,
        responseStatus: 201,
        outcomeCode: 'created',
        replayed: false,
        workRequest: openWorkRequest,
      }) satisfies WorkRequestMutationResult,
    ),
    claimWorkRequest: vi.fn(async () =>
      ({
        ok: true,
        responseStatus: 200,
        outcomeCode: 'claimed',
        replayed: false,
        workRequest: claimedWorkRequest,
      }) satisfies WorkRequestMutationResult,
    ),
    materializeWorkRequest: vi.fn(async () =>
      ({
        ok: true,
        responseStatus: 200,
        outcomeCode: 'materialized',
        replayed: false,
        workRequest: {
          ...claimedWorkRequest,
          version: 3,
          status: 'materialized',
          claim: {
            ...claimedWorkRequest.claim!,
            materializedAt: '2026-08-01T12:02:00.000Z',
          },
          updatedAt: '2026-08-01T12:02:00.000Z',
        },
      }) satisfies WorkRequestMutationResult,
    ),
    releaseWorkRequest: vi.fn(async () =>
      ({
        ok: true,
        responseStatus: 200,
        outcomeCode: 'released',
        replayed: false,
        workRequest: { ...openWorkRequest, version: 3 },
      }) satisfies WorkRequestMutationResult,
    ),
  }

  return Object.assign(createHttpFixture(), workRequests)
}

describe('API HTTP authentication boundary', () => {
  it('does not authorize unsigned identity headers in CORS preflight responses', () => {
    const headers = createCorsPreflightHeaders()

    expect(headers['access-control-allow-headers']).toBe(
      'authorization,content-type,x-devflow-diagnostic-id,x-devflow-trace-id',
    )
    expect(headers['access-control-expose-headers']).toBe(
      'x-devflow-diagnostic-id,x-devflow-trace-id',
    )
    expect(JSON.stringify(headers)).not.toMatch(/x-devflow-(user|role|organization|project)/)
  })

  it('forwards the browser Origin and Host into the local sign-in boundary', async () => {
    const repository = createHttpFixture()
    const identity = await repository.getAuthenticatedIdentity({
      provider: 'github',
      providerAccountId: 'demo:u-erich',
    })
    if (!identity) throw new Error('missing seed identity')
    vi.spyOn(repository, 'resolveOrBootstrapLocalDevelopmentIdentity').mockResolvedValueOnce({
      status: 'created',
      identity,
    })

    const result = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/auth/local/start',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          host: '127.0.0.1:4310',
          origin: 'http://127.0.0.1:4311',
        },
      },
      {
        repository,
        sessionSecret: 'server-request-test-secret',
        localAuthEnabled: true,
        postAuthRedirectUrl: 'http://127.0.0.1:4311/',
      },
    )

    expect(result).toMatchObject({
      status: 303,
      headers: { location: 'http://127.0.0.1:4311/' },
    })
  })

  it('rejects a direct run-summary POST that forges unsigned identity headers from an Origin', async () => {
    const repository = createHttpFixture()
    const uploadRunSummary = vi.spyOn(repository, 'uploadRunSummary')

    const result = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/sync/run-summary',
        headers: {
          origin: 'http://renderer.example',
          'x-devflow-session-source': 'demo',
          'x-devflow-organization-id': 'org-demo',
          'x-devflow-user-id': projectMemberSession.userId,
          'x-devflow-user-role': 'owner',
          'x-devflow-project-roles': 'p-payments:owner',
        },
        body: runSummary('run-forged-header'),
      },
      {
        repository,
        sessionSecret: 'server-request-test-secret',
        devAuthEnabled: true,
      },
    )

    expect(result).toMatchObject({ status: 401 })
    expect(uploadRunSummary).not.toHaveBeenCalled()
  })

  it('rejects unsigned identity headers for every HTTP casing of Origin', async () => {
    const repository = createHttpFixture()
    const uploadRunSummary = vi.spyOn(repository, 'uploadRunSummary')

    const result = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/sync/run-summary',
        headers: {
          Origin: 'http://renderer.example',
          'x-devflow-session-source': 'demo',
          'x-devflow-organization-id': 'org-demo',
          'x-devflow-user-id': projectMemberSession.userId,
          'x-devflow-user-role': 'owner',
          'x-devflow-project-roles': 'p-payments:owner',
        },
        body: runSummary('run-forged-header-origin-casing'),
      },
      {
        repository,
        sessionSecret: 'server-request-test-secret',
        devAuthEnabled: true,
      },
    )

    expect(result).toMatchObject({ status: 401 })
    expect(uploadRunSummary).not.toHaveBeenCalled()
  })

  it('rejects unsigned identity headers by default even without an Origin', async () => {
    const repository = createHttpFixture()
    const uploadRunSummary = vi.spyOn(repository, 'uploadRunSummary')

    const result = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/sync/run-summary',
        headers: {
          'x-devflow-session-source': 'demo',
          'x-devflow-organization-id': 'org-demo',
          'x-devflow-user-id': projectMemberSession.userId,
          'x-devflow-user-role': 'owner',
          'x-devflow-project-roles': 'p-payments:owner',
        },
        body: runSummary('run-forged-header-default'),
      },
      {
        repository,
        sessionSecret: 'server-request-test-secret',
      },
    )

    expect(result).toMatchObject({ status: 401 })
    expect(uploadRunSummary).not.toHaveBeenCalled()
  })

  it('accepts unsigned identity headers only in explicit non-browser development mode', async () => {
    const repository = createHttpFixture()
    const uploadRunSummary = vi.spyOn(repository, 'uploadRunSummary')

    const result = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/sync/run-summary',
        headers: {
          'x-devflow-session-source': 'demo',
          'x-devflow-organization-id': 'org-demo',
          'x-devflow-user-id': projectMemberSession.userId,
          'x-devflow-user-role': 'member',
          'x-devflow-project-roles': 'p-payments:member',
        },
        body: runSummary('run-explicit-dev-auth'),
      },
      {
        repository,
        sessionSecret: 'server-request-test-secret',
        devAuthEnabled: true,
      },
    )

    expect(result).toMatchObject({ status: 202 })
    expect(uploadRunSummary).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'run-explicit-dev-auth' }),
      expect.objectContaining({ source: 'demo', userId: projectMemberSession.userId }),
    )
  })

  it('accepts a direct run-summary POST authenticated with a paired bearer token', async () => {
    const repository = createHttpFixture()
    vi.spyOn(repository, 'resolveDesktopTokenSession').mockResolvedValue({
      tokenRecordId: 'desktop-token-valid',
      session: projectMemberSession,
    })
    const uploadRunSummary = vi.spyOn(repository, 'uploadRunSummary')

    const result = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/sync/run-summary',
        headers: {
          authorization: 'Bearer valid-desktop-token',
        },
        body: runSummary('run-bearer-authenticated'),
      },
      {
        repository,
        sessionSecret: 'server-request-test-secret',
      },
    )

    expect(result).toMatchObject({ status: 202 })
    expect(repository.resolveDesktopTokenSession).toHaveBeenCalledWith('valid-desktop-token')
    expect(uploadRunSummary).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'run-bearer-authenticated' }),
      {
        ...projectMemberSession,
        tokenRecordId: 'desktop-token-valid',
      },
    )
  })

  it('does not let a paired bearer token mint a replacement desktop credential', async () => {
    const repository = createHttpFixture()
    const createDesktopPairingCode = vi.spyOn(repository, 'createDesktopPairingCode')
    vi.spyOn(repository, 'resolveDesktopTokenSession').mockResolvedValue({
      tokenRecordId: 'desktop-token-valid',
      session: projectLeadSession,
    })

    const result = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/team/projects/p-payments/pairing-codes',
        headers: { authorization: 'Bearer valid-desktop-token' },
      },
      {
        repository,
        sessionSecret: 'server-request-test-secret',
      },
    )

    expect(result).toEqual({
      status: 403,
      body: { error: 'forbidden', message: 'Signed browser session required' },
    })
    expect(createDesktopPairingCode).not.toHaveBeenCalled()
  })

  it('returns 401 for an invalid bearer credential without exposing it', async () => {
    const repository = createHttpFixture()
    const bearerSecret = 'desktop-token-id.invalid-private-secret'
    vi.spyOn(repository, 'resolveDesktopTokenSession').mockResolvedValue(null)

    const result = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/sync/run-summary',
        headers: {
          authorization: `Bearer ${bearerSecret}`,
        },
        body: runSummary('run-invalid-bearer'),
      },
      {
        repository,
        sessionSecret: 'server-request-test-secret',
      },
    )

    expect(result).toEqual({
      status: 401,
      body: { error: 'unauthorized', message: 'Authentication required' },
    })
    expect(JSON.stringify(result)).not.toContain(bearerSecret)
  })

  it('fails closed without exposing a bearer secret when session lookup fails', async () => {
    const repository = createHttpFixture()
    const bearerSecret = 'desktop-token-id.copy-once-private-secret'
    vi.spyOn(repository, 'resolveDesktopTokenSession').mockRejectedValue(
      new Error(`lookup failed for Authorization: Bearer ${bearerSecret}`),
    )
    const uploadRunSummary = vi.spyOn(repository, 'uploadRunSummary')

    const result = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/sync/run-summary',
        headers: {
          authorization: `Bearer ${bearerSecret}`,
        },
        body: runSummary('run-bearer-lookup-failed'),
      },
      {
        repository,
        sessionSecret: 'server-request-test-secret',
      },
    )

    expect(result).toEqual({
      status: 503,
      body: {
        error: 'service_unavailable',
        message: 'Authentication service is temporarily unavailable',
      },
    })
    expect(JSON.stringify(result)).not.toContain(bearerSecret)
    expect(uploadRunSummary).not.toHaveBeenCalled()
  })

  it('accepts a direct run-summary POST authenticated with a signed session cookie', async () => {
    const repository = createHttpFixture()
    const uploadRunSummary = vi.spyOn(repository, 'uploadRunSummary')
    const sessionSecret = 'server-request-test-secret'
    const cookie = createSessionCookie(
      { authAccountId: projectMemberSession.authAccountId },
      sessionSecret,
    ).split(';')[0]
    vi.spyOn(repository, 'resolveBrowserSession').mockResolvedValue(projectMemberSession)

    const result = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/sync/run-summary',
        headers: { cookie },
        body: runSummary('run-cookie-authenticated'),
      },
      {
        repository,
        sessionSecret,
      },
    )

    expect(result).toMatchObject({ status: 202 })
    expect(uploadRunSummary).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'run-cookie-authenticated' }),
      projectMemberSession,
    )
  })

  it('reloads live project authority for every request made with the same cookie', async () => {
    const repository = createHttpFixture()
    const sessionSecret = 'server-request-test-secret'
    const cookie = createSessionCookie(
      { authAccountId: projectLeadSession.authAccountId },
      sessionSecret,
    ).split(';')[0]
    vi.spyOn(repository, 'resolveBrowserSession')
      .mockResolvedValueOnce(projectLeadSession)
      .mockResolvedValueOnce({ ...projectLeadSession, role: 'member', projectMemberships: [] })

    const request = {
      method: 'POST',
      pathname: '/api/team/projects/p-payments/pairing-codes',
      headers: { cookie },
    }
    const first = await resolveApiRouteRequest(request, { repository, sessionSecret })
    const afterRevocation = await resolveApiRouteRequest(request, { repository, sessionSecret })

    expect(first?.status).toBe(201)
    expect(afterRevocation).toEqual({
      status: 403,
      body: { error: 'forbidden', message: 'Project access required' },
    })
    expect(repository.resolveBrowserSession).toHaveBeenCalledTimes(2)
  })

  it('returns a fixed 503 when live browser identity cannot be loaded', async () => {
    const repository = createHttpFixture()
    const internalSecret = 'postgres://private-user:private-password@internal-db/devflow'
    vi.spyOn(repository, 'resolveBrowserSession').mockRejectedValue(
      new Error(`identity lookup failed for ${internalSecret}`),
    )
    const cookie = createSessionCookie(
      { authAccountId: projectLeadSession.authAccountId },
      'server-request-test-secret',
    ).split(';')[0]

    const result = await resolveApiRouteRequest(
      { method: 'GET', pathname: '/api/team/overview', headers: { cookie } },
      { repository, sessionSecret: 'server-request-test-secret' },
    )

    expect(result).toEqual({
      status: 503,
      body: {
        error: 'service_unavailable',
        message: 'Authentication service is temporarily unavailable',
      },
    })
    expect(JSON.stringify(result)).not.toContain(internalSecret)
  })

  it('does not downgrade an invalid cookie to unsigned development headers', async () => {
    const repository = createHttpFixture()
    const uploadRunSummary = vi.spyOn(repository, 'uploadRunSummary')

    const result = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/sync/run-summary',
        headers: {
          cookie: 'devflow_session=invalid.signed-cookie',
          'x-devflow-session-source': 'demo',
          'x-devflow-organization-id': 'org-demo',
          'x-devflow-user-id': projectMemberSession.userId,
          'x-devflow-user-role': 'member',
          'x-devflow-project-roles': 'p-payments:member',
        },
        body: runSummary('run-invalid-cookie-no-downgrade'),
      },
      {
        repository,
        sessionSecret: 'server-request-test-secret',
        devAuthEnabled: true,
      },
    )

    expect(result).toEqual({
      status: 401,
      body: { error: 'unauthorized', message: 'Authentication required' },
    })
    expect(uploadRunSummary).not.toHaveBeenCalled()
  })

  it('does not downgrade an invalid Authorization header to a valid session cookie', async () => {
    const repository = createHttpFixture()
    const resolveBrowserSession = vi.spyOn(repository, 'resolveBrowserSession')
    const sessionSecret = 'server-request-test-secret'
    const cookie = createSessionCookie(
      { authAccountId: projectMemberSession.authAccountId },
      sessionSecret,
    ).split(';')[0]

    const result = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/sync/run-summary',
        headers: { authorization: 'Basic invalid-credential', cookie },
        body: runSummary('run-invalid-authorization-no-downgrade'),
      },
      { repository, sessionSecret },
    )

    expect(result).toEqual({
      status: 401,
      body: { error: 'unauthorized', message: 'Authentication required' },
    })
    expect(resolveBrowserSession).not.toHaveBeenCalled()
  })

  it('rejects a tampered session cookie without exposing the cookie secret', async () => {
    const repository = createHttpFixture()
    const cookieSecret = 'opaque-cookie-private-secret'
    const uploadRunSummary = vi.spyOn(repository, 'uploadRunSummary')

    const result = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/sync/run-summary',
        headers: {
          cookie: `devflow_session=${cookieSecret}.invalid-signature`,
        },
        body: runSummary('run-tampered-cookie'),
      },
      {
        repository,
        sessionSecret: 'server-request-test-secret',
      },
    )

    expect(result).toEqual({
      status: 401,
      body: { error: 'unauthorized', message: 'Authentication required' },
    })
    expect(JSON.stringify(result)).not.toContain(cookieSecret)
    expect(uploadRunSummary).not.toHaveBeenCalled()
  })

  it('keeps authentication, project access, and project role failures distinct', async () => {
    const sessionSecret = 'server-request-test-secret'
    const unauthenticatedRepository = createHttpFixture()
    const inaccessibleRepository = createHttpFixture()
    const insufficientRoleRepository = createHttpFixture()
    vi.spyOn(inaccessibleRepository, 'resolveBrowserSession').mockResolvedValue(
      authenticatedWithoutProject,
    )
    vi.spyOn(insufficientRoleRepository, 'resolveBrowserSession').mockResolvedValue(
      projectMemberSession,
    )

    const unauthenticated = await resolveApiRouteRequest(
      {
        method: 'DELETE',
        pathname: '/api/runs/run-health-001',
        headers: {},
      },
      { repository: unauthenticatedRepository, sessionSecret },
    )
    const inaccessible = await resolveApiRouteRequest(
      {
        method: 'DELETE',
        pathname: '/api/runs/run-health-001',
        headers: {
          cookie: createSessionCookie(
            { authAccountId: authenticatedWithoutProject.authAccountId },
            sessionSecret,
          ).split(';')[0],
        },
      },
      { repository: inaccessibleRepository, sessionSecret },
    )
    const insufficientRole = await resolveApiRouteRequest(
      {
        method: 'DELETE',
        pathname: '/api/runs/run-health-001',
        headers: {
          cookie: createSessionCookie(
            { authAccountId: projectMemberSession.authAccountId },
            sessionSecret,
          ).split(';')[0],
        },
      },
      { repository: insufficientRoleRepository, sessionSecret },
    )

    expect(unauthenticated).toEqual({
      status: 401,
      body: { error: 'unauthorized', message: 'Authentication required' },
    })
    expect(inaccessible).toEqual({
      status: 403,
      body: { error: 'forbidden', message: 'Project access required' },
    })
    expect(insufficientRole).toEqual({
      status: 403,
      body: { error: 'forbidden', message: 'Project role lead required' },
    })
  })

  it('passes a live session_cookie principal into Work Request creation', async () => {
    const repository = createWorkRequestAwareRepository()
    const sessionSecret = 'server-request-test-secret'
    const cookie = createSessionCookie(
      { authAccountId: projectMemberSession.authAccountId },
      sessionSecret,
    ).split(';')[0]
    vi.spyOn(repository, 'resolveBrowserSession').mockResolvedValue(
      projectMemberSession,
    )
    const body = {
      projectId: 'p-payments',
      title: 'Prepare rollout',
      request: 'Keep the deployment reversible.',
      idempotencyKey: 'create:api-rollout',
      expiresAt: null,
    }

    const result = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/team/projects/p-payments/work-requests',
        headers: { cookie },
        body,
      },
      { repository, sessionSecret },
    )

    expect(result).toMatchObject({
      status: 201,
      body: { outcomeCode: 'created', replayed: false },
    })
    expect(repository.createWorkRequest).toHaveBeenCalledWith(body, {
      session: projectMemberSession,
      authentication: { kind: 'session_cookie', tokenRecordId: null },
    })
  })

  it('passes bearer token identity and tenant scope into Work Request claim', async () => {
    const repository = createWorkRequestAwareRepository()
    vi.spyOn(repository, 'resolveDesktopTokenSession').mockResolvedValue({
      tokenRecordId: 'desktop-token-record-api',
      session: projectMemberSession,
    })
    const body = {
      workRequestId: openWorkRequest.id,
      expectedVersion: 1,
      runId: 'run-api-rollout',
      idempotencyKey: 'claim:api-rollout',
    }

    const result = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: `/api/desktop/work-requests/${openWorkRequest.id}/claim`,
        headers: { authorization: 'Bearer paired-desktop-secret' },
        body,
      },
      { repository, sessionSecret: 'server-request-test-secret' },
    )

    expect(result).toMatchObject({
      status: 200,
      body: { outcomeCode: 'claimed', replayed: false },
    })
    expect(repository.claimWorkRequest).toHaveBeenCalledWith(body, {
      authentication: {
        kind: 'desktop_bearer',
        tokenRecordId: 'desktop-token-record-api',
      },
      session: expect.objectContaining({
        organizationId: 'org-demo',
        userId: projectMemberSession.userId,
        projectMemberships: [
          expect.objectContaining({
            projectId: 'p-payments',
            userId: projectMemberSession.userId,
          }),
        ],
      }),
    })
  })

  it('rejects invalid Work Request authentication without invoking lifecycle methods or reflecting secrets', async () => {
    const repository = createWorkRequestAwareRepository()
    const bearerSecret = 'desktop-token-id.invalid-work-request-secret'
    vi.spyOn(repository, 'resolveDesktopTokenSession').mockResolvedValue(null)

    const result = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: `/api/desktop/work-requests/${openWorkRequest.id}/claim`,
        headers: { authorization: `Bearer ${bearerSecret}` },
        body: {
          workRequestId: openWorkRequest.id,
          expectedVersion: 1,
          runId: 'run-api-rollout',
          idempotencyKey: 'claim:invalid-auth',
        },
      },
      { repository, sessionSecret: 'server-request-test-secret' },
    )

    expect(result).toEqual({
      status: 401,
      body: { error: 'unauthorized', message: 'Authentication required' },
    })
    expect(repository.claimWorkRequest).not.toHaveBeenCalled()
    expect(repository.materializeWorkRequest).not.toHaveBeenCalled()
    expect(repository.releaseWorkRequest).not.toHaveBeenCalled()
    expect(JSON.stringify(result)).not.toContain(bearerSecret)
  })

  it('passes a live signed-cookie principal into Team Gate Command reads', async () => {
    const repository = createHttpFixture()
    const listGateCommands = vi.spyOn(repository, 'listGateCommands')
    const sessionSecret = 'server-request-test-secret'
    const cookie = createSessionCookie(
      { authAccountId: projectLeadSession.authAccountId },
      sessionSecret,
    ).split(';')[0]
    vi.spyOn(repository, 'resolveBrowserSession').mockResolvedValue(
      projectLeadSession,
    )

    const result = await resolveApiRouteRequest(
      {
        method: 'GET',
        pathname: '/api/team/projects/p-payments/gate-commands',
        headers: { cookie },
      },
      { repository, sessionSecret },
    )

    expect(result).toEqual({ status: 200, body: { commands: [] } })
    expect(listGateCommands).toHaveBeenCalledWith('p-payments', {
      session: projectLeadSession,
      authentication: { kind: 'session_cookie', tokenRecordId: null },
    })
  })

  it('never treats development headers as browser authority for Gate Commands', async () => {
    const repository = createHttpFixture()
    const listGateCommands = vi.spyOn(repository, 'listGateCommands')

    const result = await resolveApiRouteRequest(
      {
        method: 'GET',
        pathname: '/api/team/projects/p-payments/gate-commands',
        headers: {
          'x-devflow-session-source': 'demo',
          'x-devflow-organization-id': 'org-demo',
          'x-devflow-user-id': projectLeadSession.userId,
          'x-devflow-user-role': 'lead',
          'x-devflow-project-roles': 'p-payments:lead',
        },
      },
      {
        repository,
        sessionSecret: 'server-request-test-secret',
        devAuthEnabled: true,
      },
    )

    expect(result).toEqual({
      status: 403,
      body: {
        error: 'forbidden',
        message: 'This authentication method cannot perform that Gate Command operation.',
        outcomeCode: 'authentication_forbidden',
        replayed: false,
      },
    })
    expect(listGateCommands).not.toHaveBeenCalled()
  })

  it('passes the exact paired token principal into the Desktop Gate inbox', async () => {
    const repository = createHttpFixture()
    const listGateCommandInbox = vi.spyOn(repository, 'listGateCommandInbox')
    vi.spyOn(repository, 'resolveDesktopTokenSession').mockResolvedValue({
      tokenRecordId: 'desktop-token-record-gate',
      session: projectMemberSession,
    })

    const result = await resolveApiRouteRequest(
      {
        method: 'GET',
        pathname: '/api/desktop/projects/p-payments/gate-commands/inbox',
        headers: { authorization: 'Bearer paired-desktop-secret' },
      },
      { repository, sessionSecret: 'server-request-test-secret' },
    )

    expect(result).toEqual({ status: 200, body: { commands: [] } })
    expect(listGateCommandInbox).toHaveBeenCalledWith('p-payments', {
      session: projectMemberSession,
      authentication: {
        kind: 'desktop_bearer',
        tokenRecordId: 'desktop-token-record-gate',
      },
    })
  })

  it('routes GitHub Delivery through the unified signed-cookie boundary', async () => {
    const repository = createHttpFixture()
    const getGitHubRepositoryBinding = vi.spyOn(
      repository,
      'getGitHubRepositoryBinding',
    )
    const sessionSecret = 'server-request-test-secret'
    const cookie = createSessionCookie(
      { authAccountId: projectLeadSession.authAccountId },
      sessionSecret,
    ).split(';')[0]
    vi.spyOn(repository, 'resolveBrowserSession').mockResolvedValue(
      projectLeadSession,
    )
    const result = await resolveApiRouteRequest(
      {
        method: 'GET',
        pathname: '/api/team/projects/p-payments/github-repository-binding',
        headers: { cookie },
      },
      { repository, sessionSecret },
    )

    expect(result).toEqual({ status: 200, body: { binding: null } })
    expect(getGitHubRepositoryBinding).toHaveBeenCalledWith(
      'p-payments',
      {
        session: projectLeadSession,
        authentication: { kind: 'session_cookie', tokenRecordId: null },
      },
    )
  })

  it('routes repository-binding sync only through the exact paired Desktop bearer scope', async () => {
    const repository = createHttpFixture()
    const getGitHubRepositoryBinding = vi.spyOn(
      repository,
      'getGitHubRepositoryBinding',
    )
    vi.spyOn(repository, 'resolveDesktopTokenSession').mockResolvedValue({
      tokenRecordId: 'desktop-token-record-binding',
      session: projectMemberSession,
    })

    const paired = await resolveApiRouteRequest(
      {
        method: 'GET',
        pathname: '/api/desktop/projects/p-payments/github-repository-binding',
        headers: { authorization: 'Bearer paired-desktop-secret' },
      },
      { repository, sessionSecret: 'server-request-test-secret' },
    )

    expect(paired).toEqual({ status: 200, body: { binding: null } })
    expect(getGitHubRepositoryBinding).toHaveBeenCalledWith('p-payments', {
      session: projectMemberSession,
      authentication: {
        kind: 'desktop_bearer',
        tokenRecordId: 'desktop-token-record-binding',
      },
    })

    const sessionSecret = 'server-request-test-secret'
    const cookie = createSessionCookie(
      { authAccountId: projectLeadSession.authAccountId },
      sessionSecret,
    ).split(';')[0]
    vi.spyOn(repository, 'resolveBrowserSession').mockResolvedValue(
      projectLeadSession,
    )
    await expect(
      resolveApiRouteRequest(
        {
          method: 'GET',
          pathname: '/api/desktop/projects/p-payments/github-repository-binding',
          headers: { cookie },
        },
        { repository, sessionSecret },
      ),
    ).resolves.toMatchObject({
      status: 403,
      body: { outcomeCode: 'authentication_forbidden' },
    })

    vi.spyOn(repository, 'resolveDesktopTokenSession').mockResolvedValue({
      tokenRecordId: 'desktop-token-record-binding',
      session: authenticatedWithoutProject,
    })
    await expect(
      resolveApiRouteRequest(
        {
          method: 'GET',
          pathname: '/api/desktop/projects/p-payments/github-repository-binding',
          headers: { authorization: 'Bearer paired-desktop-secret' },
        },
        { repository, sessionSecret },
      ),
    ).resolves.toMatchObject({
      status: 403,
      body: { outcomeCode: 'project_forbidden' },
    })
  })

  it('does not let a project-scoped bearer read or sync another project', async () => {
    const repository = createHttpFixture()
    const getGitHubRepositoryBinding = vi.spyOn(repository, 'getGitHubRepositoryBinding')
    const uploadRunSummary = vi.spyOn(repository, 'uploadRunSummary')
    vi.spyOn(repository, 'resolveDesktopTokenSession').mockResolvedValue({
      tokenRecordId: 'desktop-token-payments-only',
      session: projectMemberSession,
    })
    const headers = { authorization: 'Bearer paired-desktop-secret' }

    await expect(
      resolveApiRouteRequest(
        {
          method: 'GET',
          pathname: '/api/desktop/projects/p-admin/github-repository-binding',
          headers,
        },
        { repository, sessionSecret: 'server-request-test-secret' },
      ),
    ).resolves.toMatchObject({
      status: 403,
      body: { outcomeCode: 'project_forbidden' },
    })
    await expect(
      resolveApiRouteRequest(
        {
          method: 'POST',
          pathname: '/api/sync/run-summary',
          headers,
          body: { ...runSummary('run-cross-project'), projectId: 'p-admin' },
        },
        { repository, sessionSecret: 'server-request-test-secret' },
      ),
    ).resolves.toEqual({
      status: 403,
      body: { error: 'forbidden', message: 'Desktop credential project mismatch' },
    })

    expect(getGitHubRepositoryBinding).not.toHaveBeenCalled()
    expect(uploadRunSummary).not.toHaveBeenCalled()
  })

  it('keeps GitHub Delivery routes visible with a fixed unavailable result when the App is not configured', async () => {
    const repository = createHttpFixture()
    const sessionSecret = 'server-request-test-secret'
    const cookie = createSessionCookie(
      { authAccountId: projectOwnerSession.authAccountId },
      sessionSecret,
    ).split(';')[0]
    vi.spyOn(repository, 'resolveBrowserSession').mockResolvedValue(
      projectOwnerSession,
    )

    const result = await resolveApiRouteRequest(
      {
        method: 'PUT',
        pathname: '/api/team/projects/p-payments/github-repository-binding',
        headers: { cookie },
        body: {
          installationId: '12345',
          repositoryId: '98765',
          expectedStateVersion: 0,
        },
      },
      { repository, sessionSecret },
    )

    expect(result).toEqual({
      status: 503,
      body: {
        error: 'service_unavailable',
        message: 'The GitHub delivery operation could not be completed safely.',
        code: 'github_delivery_unavailable',
        retryable: true,
        phase: 'binding',
      },
    })
  })
})

describe('API HTTP internal error boundary', () => {
  it('returns a fixed 500 response without exposing an internal error message', () => {
    const secret = 'postgres://private-user:private-password@internal-db/devflow'

    const result = createInternalErrorResponse(
      new Error(`database connection failed for ${secret}`),
    )

    expect(result).toEqual({
      status: 500,
      body: {
        error: 'internal_error',
        message: 'Unexpected API error',
      },
    })
    expect(JSON.stringify(result)).not.toContain(secret)
  })
})

describe('API HTTP worker job dispatch boundary', () => {
  it('rejects unauthenticated /api/worker/jobs calls with 401 and dispatches authenticated enqueue, read, and worker claim/complete', async () => {
    const repository = createHttpFixture()
    const executionJobRepository = new SeedExecutionJobRepository({
      projectExists: (orgId, projectId) => orgId === 'org-demo' && projectId === 'p-payments',
    })
    const sessionSecret = 'server-request-test-secret'
    const cookie = createSessionCookie(
      { authAccountId: projectMemberSession.authAccountId },
      sessionSecret,
    ).split(';')[0]
    vi.spyOn(repository, 'resolveBrowserSession').mockResolvedValue(projectMemberSession)
    const resolveWorkerPrincipal = (token: string) =>
      token === 'worker-secret-token'
        ? {
            kind: 'worker' as const,
            workerId: 'worker-eu-1',
            orgIds: ['org-demo'],
            permissions: ['claim', 'heartbeat', 'complete', 'fail', 'reconcile', 'read'] as const,
          }
        : null

    const submission = {
      orgId: 'org-demo',
      projectId: 'p-payments',
      idempotencyKey: 'dispatch-job-1',
      executorKind: 'native',
      sandboxMode: 'docker',
      payload: { task: 'verify' },
    }

    // 1. Unauthenticated requests always receive 401 (even without an executionJobRepository configured).
    expect(
      await resolveApiRouteRequest(
        { method: 'POST', pathname: '/api/worker/jobs', headers: {}, body: submission },
        { repository, sessionSecret },
      ),
    ).toEqual({ status: 401, body: { error: 'unauthorized' } })
    expect(
      await resolveApiRouteRequest(
        { method: 'POST', pathname: '/api/worker/jobs/claim', headers: {}, body: { leaseDurationMs: 10_000 } },
        { repository, executionJobRepository, resolveWorkerPrincipal, sessionSecret },
      ),
    ).toEqual({ status: 401, body: { error: 'unauthorized' } })

    // 1b. Authenticated enqueue without executionJobRepository fails closed with 503; desktop bearer gets 403.
    expect(
      await resolveApiRouteRequest(
        { method: 'POST', pathname: '/api/worker/jobs', headers: { cookie }, body: submission },
        { repository, sessionSecret },
      ),
    ).toMatchObject({ status: 503, body: { error: 'service_unavailable' } })
    vi.spyOn(repository, 'resolveDesktopTokenSession').mockResolvedValueOnce({
      tokenRecordId: 'desktop-token-valid',
      session: projectMemberSession,
    })
    expect(
      await resolveApiRouteRequest(
        {
          method: 'POST',
          pathname: '/api/worker/jobs',
          headers: { authorization: 'Bearer paired-desktop-token' },
          body: submission,
        },
        { repository, executionJobRepository, resolveWorkerPrincipal, sessionSecret },
      ),
    ).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } })

    // 2. Cross-origin browser cookie enqueue is rejected with 403.
    expect(
      await resolveApiRouteRequest(
        {
          method: 'POST',
          pathname: '/api/worker/jobs',
          headers: { cookie, origin: 'https://evil.example' },
          body: submission,
        },
        {
          repository,
          executionJobRepository,
          postAuthRedirectUrl: 'http://127.0.0.1:4311/',
          sessionSecret,
        },
      ),
    ).toMatchObject({ status: 403, body: { error: 'forbidden' } })

    // 3. Authenticated browser session enqueues and inspects the job.
    const enqueued = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/worker/jobs',
        headers: { cookie, origin: 'http://127.0.0.1:4311' },
        body: submission,
      },
      {
        repository,
        executionJobRepository,
        postAuthRedirectUrl: 'http://127.0.0.1:4311/',
        sessionSecret,
      },
    )
    expect(enqueued?.status).toBe(201)
    const job = (enqueued?.body as { job: ExecutionJob }).job
    expect(job.status).toBe('queued')

    const readBack = await resolveApiRouteRequest(
      { method: 'GET', pathname: `/api/worker/jobs/${job.id}`, headers: { cookie } },
      { repository, executionJobRepository, sessionSecret },
    )
    expect(readBack).toMatchObject({ status: 200, body: { job: { id: job.id, status: 'queued' } } })

    // 4. Verified worker principal claims and completes the job, and cannot access non-worker routes.
    const claimed = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/worker/jobs/claim',
        headers: { authorization: 'Bearer worker-secret-token' },
        body: { leaseDurationMs: 30_000 },
      },
      { repository, executionJobRepository, resolveWorkerPrincipal, sessionSecret },
    )
    expect(claimed?.status).toBe(200)
    const leasedJob = (claimed?.body as { job: ExecutionJob }).job
    expect(leasedJob).toMatchObject({ id: job.id, status: 'leased', leaseEpoch: 1, leaseOwner: 'worker-eu-1' })

    const completed = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: `/api/worker/jobs/${job.id}/complete`,
        headers: { authorization: 'Bearer worker-secret-token' },
        body: {
          leaseEpoch: leasedJob.leaseEpoch,
          inputDigest: leasedJob.inputDigest,
          resultDigest: await digestExecutionJson({ ok: true }),
          resultSummary: { ok: true },
        },
      },
      { repository, executionJobRepository, resolveWorkerPrincipal, sessionSecret },
    )
    expect(completed).toMatchObject({ status: 200, body: { job: { id: job.id, status: 'completed' } } })

    // Worker bearer token must never authenticate non-worker routes.
    expect(
      await resolveApiRouteRequest(
        {
          method: 'GET',
          pathname: '/api/team/overview',
          headers: { authorization: 'Bearer worker-secret-token' },
        },
        { repository, executionJobRepository, resolveWorkerPrincipal, sessionSecret },
      ),
    ).toMatchObject({ status: 401 })
  })

  it('forwards searchParams for GET /api/worker/jobs and publishes execution_job.updated events on mutations and reconciliation', async () => {
    let nowMs = 1_000
    const repository = createHttpFixture()
    const executionJobRepository = new SeedExecutionJobRepository({
      projectExists: (orgId, projectId) =>
        orgId === 'org-demo' && ['p-payments', 'p-admin'].includes(projectId),
      now: () => new Date(nowMs),
    })
    const sessionSecret = 'server-request-test-secret'
    const workerSigningSecret = 'worker-signing-secret-with-at-least-32-bytes'
    const resolveWorkerPrincipal = createWorkerPrincipalResolver({ signingSecret: workerSigningSecret })
    const workerToken = mintWorkerToken(
      {
        workerId: 'worker-eu-1',
        orgIds: ['org-demo'],
        permissions: ['claim', 'heartbeat', 'complete', 'fail', 'reconcile', 'read'],
        exp: Math.floor(Date.now() / 1000) + 300,
      },
      workerSigningSecret,
    )
    const cookie = createSessionCookie(
      { authAccountId: projectMemberSession.authAccountId },
      sessionSecret,
    ).split(';')[0]
    vi.spyOn(repository, 'resolveBrowserSession').mockResolvedValue(projectMemberSession)

    const eventBus = new TenantEventBus()
    const events: TenantEvent[] = []
    eventBus.subscribe('org-demo', (event) => events.push(event), { projectId: 'p-payments' })

    const submission = {
      orgId: 'org-demo',
      projectId: 'p-payments',
      idempotencyKey: 'list-and-events-job-1',
      executorKind: 'native',
      sandboxMode: 'docker',
      payload: { prompt: 'list-test' },
      maxAttempts: 2,
    }

    const created = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/worker/jobs',
        headers: { cookie },
        body: submission,
      },
      { repository, executionJobRepository, eventBus, sessionSecret },
    )
    expect(created?.status).toBe(201)
    const job = (created?.body as { job: ExecutionJob }).job

    // Idempotent replay (200) must not emit a duplicate update event.
    const replayed = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/worker/jobs',
        headers: { cookie },
        body: submission,
      },
      { repository, executionJobRepository, eventBus, sessionSecret },
    )
    expect(replayed?.status).toBe(200)

    // GET /api/worker/jobs?projectId=p-payments&status=queued filters via searchParams.
    const listedQueued = await resolveApiRouteRequest(
      {
        method: 'GET',
        pathname: '/api/worker/jobs',
        searchParams: new URLSearchParams('projectId=p-payments&status=queued'),
        headers: { cookie },
      },
      { repository, executionJobRepository, eventBus, sessionSecret },
    )
    expect(listedQueued).toMatchObject({
      status: 200,
      body: { jobs: [expect.objectContaining({ id: job.id, projectId: 'p-payments', status: 'queued' })] },
    })

    const listedCompleted = await resolveApiRouteRequest(
      {
        method: 'GET',
        pathname: '/api/worker/jobs',
        searchParams: new URLSearchParams('projectId=p-payments&status=completed'),
        headers: { cookie },
      },
      { repository, executionJobRepository, eventBus, sessionSecret },
    )
    expect(listedCompleted).toEqual({ status: 200, body: { jobs: [] } })

    // Unauthorized project filter is rejected.
    expect(
      await resolveApiRouteRequest(
        {
          method: 'GET',
          pathname: '/api/worker/jobs',
          searchParams: new URLSearchParams('projectId=p-admin'),
          headers: { cookie },
        },
        { repository, executionJobRepository, eventBus, sessionSecret },
      ),
    ).toMatchObject({ status: 403 })

    // Claim via signed worker token publishes leased update.
    const claimed = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/worker/jobs/claim',
        headers: { 'x-devflow-worker-token': workerToken },
        body: { leaseDurationMs: 5_000 },
      },
      { repository, executionJobRepository, resolveWorkerPrincipal, eventBus, sessionSecret },
    )
    expect(claimed).toMatchObject({ status: 200, body: { job: { id: job.id, status: 'leased' } } })

    // Advance past lease expiry and reconcile via worker token.
    nowMs += 10_000
    const reconciled = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/worker/jobs/reconcile',
        headers: { authorization: `Bearer ${workerToken}` },
        body: {},
      },
      { repository, executionJobRepository, resolveWorkerPrincipal, eventBus, sessionSecret },
    )
    expect(reconciled).toMatchObject({
      status: 200,
      body: { processedCount: 1, requeuedJobIds: [job.id], timedOutJobIds: [] },
    })

    expect(events).toMatchObject([
      { type: 'execution_job.updated', orgId: 'org-demo', projectId: 'p-payments', payload: { id: job.id, status: 'queued', leaseEpoch: 0 } },
      { type: 'execution_job.updated', orgId: 'org-demo', projectId: 'p-payments', payload: { id: job.id, status: 'leased', leaseEpoch: 1 } },
      { type: 'execution_job.updated', orgId: 'org-demo', projectId: 'p-payments', payload: { id: job.id, status: 'queued', leaseEpoch: 1 } },
    ])
  })

  it('wires worker budget reserve/settle with live authorization and propagates x-devflow-trace-id to headers and quota audits', async () => {
    const repository = createHttpFixture()
    await repository.saveRuntimeBudgetPolicy(
      {
        projectId: 'p-payments',
        enabled: true,
        monthlyLimitUsd: 1000,
        warningThresholdUsd: 800,
        currency: 'USD',
        updatedAt: new Date().toISOString(),
      },
      projectOwnerSession,
    )
    const executionJobRepository = new SeedExecutionJobRepository({
      projectExists: (orgId, projectId) => orgId === 'org-demo' && projectId === 'p-payments',
    })
    const sessionSecret = 'server-request-test-secret'
    const workerSigningSecret = 'worker-signing-secret-with-at-least-32-bytes'
    const resolveWorkerPrincipal = createWorkerPrincipalResolver({ signingSecret: workerSigningSecret })
    const workerToken = mintWorkerToken(
      {
        workerId: 'worker-budget-1',
        orgIds: ['org-demo'],
        permissions: ['claim', 'heartbeat', 'complete', 'fail', 'reconcile', 'read'],
        exp: Math.floor(Date.now() / 1000) + 300,
      },
      workerSigningSecret,
    )
    const cookie = createSessionCookie(
      { authAccountId: projectMemberSession.authAccountId },
      sessionSecret,
    ).split(';')[0]
    vi.spyOn(repository, 'resolveBrowserSession').mockResolvedValue(projectMemberSession)

    const enqueued = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/worker/jobs',
        headers: { cookie, 'x-devflow-trace-id': 'trace-sr-enqueue' },
        body: {
          orgId: 'org-demo',
          projectId: 'p-payments',
          idempotencyKey: 'sr-budget-job-1',
          executorKind: 'native',
          sandboxMode: 'docker',
          payload: { prompt: 'budget-e2e' },
        },
      },
      { repository, executionJobRepository, resolveWorkerPrincipal, sessionSecret },
    )
    expect(enqueued).toMatchObject({
      status: 201,
      headers: { 'x-devflow-trace-id': 'trace-sr-enqueue' },
      body: { traceId: 'trace-sr-enqueue' },
    })
    const job = (enqueued?.body as { job: ExecutionJob }).job

    const claimed = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: '/api/worker/jobs/claim',
        headers: { authorization: `Bearer ${workerToken}`, 'x-devflow-trace-id': 'trace-sr-claim' },
        body: { leaseDurationMs: 30_000 },
      },
      { repository, executionJobRepository, resolveWorkerPrincipal, sessionSecret },
    )
    expect(claimed).toMatchObject({
      status: 200,
      headers: { 'x-devflow-trace-id': 'trace-sr-claim' },
    })
    const leased = (claimed?.body as { job: ExecutionJob }).job

    const quote = {
      id: 'call-sr-1',
      projectId: 'spoof',
      model: 'deepseek-flash',
      providerId: 'deepseek',
      inputTokens: 1000,
      maxOutputTokens: 100,
      billingProvider: 'deepseek',
    }
    const reserved = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: `/api/worker/jobs/${job.id}/budget/reserve`,
        headers: { authorization: `Bearer ${workerToken}`, 'X-DevFlow-Trace-Id': 'trace-sr-reserve' },
        body: { leaseEpoch: leased.leaseEpoch, quote },
      },
      { repository, executionJobRepository, resolveWorkerPrincipal, sessionSecret },
    )
    expect(reserved).toMatchObject({
      status: 200,
      headers: { 'x-devflow-trace-id': 'trace-sr-reserve' },
      body: { accepted: true, traceId: 'trace-sr-reserve' },
    })

    // Quota block must preserve x-devflow-trace-id in security_audit_events.
    vi.spyOn(repository.security, 'getQuota').mockRejectedValueOnce(new Error('quota down'))
    const blocked = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: `/api/worker/jobs/${job.id}/budget/reserve`,
        headers: { authorization: `Bearer ${workerToken}`, 'x-devflow-trace-id': 'trace-sr-quota-block' },
        body: { leaseEpoch: leased.leaseEpoch, quote: { ...quote, id: 'call-sr-blocked' } },
      },
      { repository, executionJobRepository, resolveWorkerPrincipal, sessionSecret },
    )
    expect(blocked).toMatchObject({
      status: 402,
      headers: { 'x-devflow-trace-id': 'trace-sr-quota-block' },
      body: { accepted: false, orgQuota: { reason: 'quota_unavailable' }, traceId: 'trace-sr-quota-block' },
    })
    expect(
      await repository.security.listSecurityEvents('org-demo', { eventType: 'quota_blocked', limit: 5, offset: 0 }),
    ).toEqual([
      expect.objectContaining({
        eventType: 'quota_blocked',
        projectId: 'p-payments',
        actorId: projectMemberSession.userId,
        traceId: 'trace-sr-quota-block',
      }),
    ])

    // Live revocation denies new reserve with 403 while permitting settle of the active reservation.
    vi.spyOn(repository.security, 'activeMember').mockResolvedValueOnce(null)
    const denied = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: `/api/worker/jobs/${job.id}/budget/reserve`,
        headers: { authorization: `Bearer ${workerToken}`, 'x-devflow-trace-id': 'trace-sr-revoked' },
        body: { leaseEpoch: leased.leaseEpoch, quote: { ...quote, id: 'call-sr-revoked' } },
      },
      { repository, executionJobRepository, resolveWorkerPrincipal, sessionSecret },
    )
    expect(denied).toMatchObject({
      status: 403,
      headers: { 'x-devflow-trace-id': 'trace-sr-revoked' },
      body: { code: 'FORBIDDEN', traceId: 'trace-sr-revoked' },
    })

    const settled = await resolveApiRouteRequest(
      {
        method: 'POST',
        pathname: `/api/worker/jobs/${job.id}/budget/settle`,
        headers: { authorization: `Bearer ${workerToken}`, 'x-devflow-trace-id': 'trace-sr-settle' },
        body: {
          leaseEpoch: leased.leaseEpoch,
          settlement: {
            id: quote.id,
            projectId: 'spoof',
            state: 'completed',
            usage: { inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheMissTokens: 80, cacheStatus: 'complete' },
          },
        },
      },
      { repository, executionJobRepository, resolveWorkerPrincipal, sessionSecret },
    )
    expect(settled).toEqual({
      status: 200,
      headers: { 'x-devflow-trace-id': 'trace-sr-settle' },
      body: { ok: true, traceId: 'trace-sr-settle' },
    })
  })
})
