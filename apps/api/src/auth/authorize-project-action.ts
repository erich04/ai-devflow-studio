import { randomUUID } from 'node:crypto'
import { isTenantIdentifier, type OrgQuota, type OrgQuotaUpdateInput, type SecurityAuditEvent,
  type SecurityAuditFilter, type SecurityAuditInput, type TeamSession, type Role } from '@ai-devflow/shared'
import { logCrossTenantAttempt, type SecurityAuditSink } from '../db/tenant-context'
import type { RequestPrincipal, RequestAuthentication } from './request-auth'

export type TenantAction = 'read' | 'write' | 'gate_decide' | 'budget_write' | 'org_admin' | 'memory_bank_resolve'
type TenantRole = Role | 'viewer'
const ranks: Record<TenantRole, number> = { viewer: 0, member: 1, lead: 2, owner: 3 }
const minimum: Record<TenantAction, number> = { read: 0, memory_bank_resolve: 0, write: 1, gate_decide: 1, budget_write: 1, org_admin: 3 }

export type TenantResource = 'work' | 'run' | 'gate' | 'receipt'
export type TenantResourceScope = { orgId: string; projectId: string | null }
export type TenantSecurityRepository = SecurityAuditSink & {
  activeMember(principal: RequestPrincipal): Promise<TeamSession | null>
  activeProjectAccess?(orgId: string, projectId: string, userId: string): Promise<boolean>
  projectOrganization(orgId: string, projectId: string): Promise<string | null>
  desktopCredential(orgId: string, actorId: string, tokenId: string): Promise<{ projectId: string; role: Role } | null>
  resourceScope(orgId: string, kind: TenantResource, id: string): Promise<TenantResourceScope | null>
  getQuota(orgId: string): Promise<OrgQuota>
  updateQuota(orgId: string, actorId: string, input: OrgQuotaUpdateInput): Promise<OrgQuota>
  listSecurityEvents(orgId: string, filter: SecurityAuditFilter): Promise<SecurityAuditEvent[]>
}
export class TenantAccessError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
  response() { return { status: this.status, body: { error: this.code, message: this.message } } }
}

export async function authorizeProjectAction(repository: TenantSecurityRepository | { security: TenantSecurityRepository }, principal: RequestPrincipal | null | undefined,
  projectId: string | null, action: TenantAction, options: { targetOrgId?: string; traceId?: string; allowArchived?: boolean } = {}) {
  const repo = 'security' in repository ? repository.security : repository
  const session = principal?.session
  const traceId = options.traceId ?? randomUUID()
  const orgId = session?.organizationId
  const actorId = session?.userId
  const kind = principal?.authentication?.kind
  let auditActor: Pick<SecurityAuditInput, 'orgId' | 'actorId' | 'actorKind'> = {
    orgId: 'system:anonymous', actorId: null, actorKind: 'anonymous',
  }
  async function deny(status: number, reason: string, code = status === 401 ? 'unauthorized' : 'forbidden'): Promise<never> {
    // Unattributed requests belong to the system audit partition, never an organization named by the caller.
    await repo.recordSecurityEvent({ eventType: 'auth_denied', ...auditActor, projectId, action, traceId, result: 'denied', reason })
    throw new TenantAccessError(status, code, reason)
  }
  if (!principal || !session || !isTenantIdentifier(actorId) || !isTenantIdentifier(orgId) ||
      (session.source !== 'authenticated' && !(kind === 'development_header' && session.source === 'demo'))) return deny(401, 'Authentication required')
  if (session.source === 'authenticated' && (typeof session.authAccountId !== 'string' || !session.authAccountId.trim())) return deny(401, 'Authenticated account required')
  if (!kind || !['session_cookie','desktop_bearer','development_header'].includes(kind)) return deny(401, 'Invalid credential')
  const live = await repo.activeMember(principal)
  if (!live || live.userId !== actorId || live.organizationId !== orgId ||
      (session.source === 'authenticated' && (live.source !== 'authenticated' || live.authAccountId !== session.authAccountId))) return deny(403, 'Active organization membership required')
  async function cross(targetOrgId: string | null): Promise<never> {
    await logCrossTenantAttempt(repo, { actorId: actorId!, actorKind: kind!, actorOrgId: orgId!, targetOrgId, projectId, action, traceId,
      reason: 'Target is outside the authorized organization' })
    return deny(403, 'Project or organization access denied', 'CROSS_TENANT_ACCESS_DENIED')
  }
  let credential: { projectId: string; role: Role } | null = null
  if (principal.authentication.kind === 'desktop_bearer') {
    credential = await repo.desktopCredential(orgId, actorId, principal.authentication.tokenRecordId)
    if (!credential || !['lead','member'].includes(credential.role)) return deny(401, 'Desktop credential is unavailable')
  }
  auditActor = { orgId: live.organizationId, actorId: live.userId, actorKind: kind }
  if (live.source === 'authenticated' && live.organizationStatus === 'archived' && !options.allowArchived) return deny(403, 'Active organization membership required')
  if (!Object.hasOwn(minimum, action)) return deny(403, 'Unknown tenant action')
  if (options.targetOrgId !== undefined && options.targetOrgId !== orgId) return cross(options.targetOrgId)
  if (![live.role, session.role].every(role => Object.hasOwn(ranks, role))) return deny(403, 'Invalid membership role')
  if (action === 'org_admin' && (session.role !== 'owner' || live.role !== 'owner')) return deny(403, 'Organization owner role required')
  if (action === 'org_admin' && kind === 'desktop_bearer') return deny(403, 'A browser session is required')
  if (projectId !== null) {
    if (!isTenantIdentifier(projectId)) return deny(400, 'Invalid project identifier', 'bad_request')
    const target = await repo.projectOrganization(orgId, projectId)
    if (target === null) return deny(404, 'Project not found', 'not_found')
    if (target !== orgId) return cross(target)
    if (credential && credential.projectId !== projectId) return deny(403, 'Desktop credential project mismatch')
  }
  // Both the presented authority and current membership cap each other. Refreshing a
  // stale session cannot regain removed rights or expand a single-project credential.
  function roleFor(s: TeamSession, id: string | null): TenantRole | undefined {
    if ((s.role as TenantRole) === 'viewer' && (id === null || s.projectMemberships.some(m => m.projectId === id && m.userId === actorId))) return 'viewer'
    return id === null || s.role === 'owner' ? s.role : s.projectMemberships.find(m => m.userId === actorId && m.projectId === id)?.role
  }
  const roles = [roleFor(live, projectId), roleFor(session, projectId), ...(credential ? [credential.role] : [])]
  if (roles.some(role => role === undefined || !Object.hasOwn(ranks, role))) return deny(403, 'Project access required')
  const role = (roles as TenantRole[]).reduce((a, b) => ranks[a] <= ranks[b] ? a : b)
  if (ranks[role] < minimum[action]) return deny(403, action === 'org_admin' ? 'Organization owner role required' : 'Insufficient role for this action')
  return { orgId, projectId, actorId, role, credentialKind: kind as RequestAuthentication['kind'], traceId, live, credential }
}

export function auditForPrincipal(principal: RequestPrincipal, action: string, eventType: SecurityAuditInput['eventType'],
  result: SecurityAuditInput['result'], reason: string, projectId: string | null = null): SecurityAuditInput {
  return { orgId: principal.session.organizationId, actorId: principal.session.userId, actorKind: principal.authentication.kind,
    eventType, action, result, reason, projectId }
}

export function restrictPrincipal(principal: RequestPrincipal, verified: Awaited<ReturnType<typeof authorizeProjectAction>>): RequestPrincipal {
  const { session } = principal
  const { live, credential } = verified
  const lower = (a: Role, b: Role): Role => ranks[a] <= ranks[b] ? a : b
  const role = credential ? lower(lower(session.role, live.role), credential.role) : lower(session.role, live.role)
  const projectIds = new Set([...live.projectMemberships, ...session.projectMemberships].map(m => m.projectId))
  const projectMemberships = [...projectIds].flatMap(projectId => {
    if (credential && credential.projectId !== projectId) return []
    const requested = session.projectMemberships.find(m => m.userId === session.userId && m.projectId === projectId)?.role
    const current = live.projectMemberships.find(m => m.userId === live.userId && m.projectId === projectId)?.role
    // Explicit membership is required for pairing and override routes, even for an owner.
    if (!requested && (session.role !== 'owner' || role === 'owner')) return []
    if (!current && live.role !== 'owner') return []
    const allowed = lower(requested ?? session.role, current ?? live.role)
    return [{ projectId, userId: session.userId, role: credential ? lower(allowed, credential.role) : allowed }]
  })
  return { ...principal, session: { ...session, role, projectMemberships } }
}
