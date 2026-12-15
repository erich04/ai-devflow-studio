import { parseCollaborationCommand } from '@ai-devflow/shared'
import { authorizeProjectAction, TenantAccessError } from '../auth/authorize-project-action'
import type { RequestPrincipal } from '../auth/request-auth'
import type { ApiRouteRequest, ApiRouteRequestOptions } from '../server-request'
import type { ApiRouteResult } from './team-routes'

export async function runCollaborationRoute(
  request: ApiRouteRequest,
  options: ApiRouteRequestOptions,
  principal: RequestPrincipal | null,
): Promise<ApiRouteResult | null> {
  const route =
    /^\/api\/team\/projects\/([\w-]{1,128})\/runs\/([a-zA-Z0-9][a-zA-Z0-9._:-]{0,199})\/collaboration$/u.exec(
      request.pathname,
    )
  if (!route) return null
  const projectId = route[1]!,
    runId = route[2]!,
    write = request.method === 'POST'
  if (!write && request.method !== 'GET') return { status: 405, body: { error: 'method_not_allowed' } }
  if (write && principal?.authentication.kind === 'session_cookie') {
    const origin = request.headers.origin
    const expected = options.postAuthRedirectUrl ? new URL(options.postAuthRedirectUrl).origin : null
    if (
      (origin !== undefined && origin !== expected) ||
      (origin === undefined && request.headers['sec-fetch-site'] !== undefined)
    )
      return { status: 403, body: { error: 'origin_mismatch' } }
  }
  try {
    const auth = await authorizeProjectAction(
      options.repository.security,
      principal,
      projectId,
      write ? 'write' : 'read',
    )
    const command = write ? parseCollaborationCommand(request.body) : undefined
    if (write && !command) return { status: 400, body: { error: 'invalid_collaboration' } }
    const { view, appended } = await options.repository.collaborate(
      {
        organizationId: auth.orgId,
        projectId,
        runId,
        userId: auth.actorId,
        role: auth.role,
        session: auth.live,
        ...(principal?.authentication.kind === 'desktop_bearer' && {
          desktopTokenId: principal.authentication.tokenRecordId,
        }),
      },
      command,
    )
    if (appended)
      options.eventBus?.publish({
        orgId: auth.orgId,
        projectId,
        type: 'collaboration.updated',
        payload: { runId, version: view.version },
      })
    return { status: appended ? 201 : 200, body: view }
  } catch (error) {
    if (error instanceof TenantAccessError) return { status: error.status, body: { error: error.code } }
    throw error
  }
}
