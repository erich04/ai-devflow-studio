import { isTenantIdentifier, parseOrgQuotaUpdate, type OrgQuota, type SecurityAuditEvent } from '@ai-devflow/shared'
import type { TenantSecurityRepository } from '../auth/authorize-project-action'
import { withTenantTransaction, setTenantContext, lookupTenantRoutes, insertSecurityEvent } from '../db/tenant-context'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { OrganizationAccess, Role } from '@ai-devflow/shared'
import type { TeamDbRepositoryClient } from '../db/client'
import { withTeamDbTransaction, type TeamDbTransactionClient } from '../db/transaction'

export type OrganizationMemberUpdate = { role: Role; status: 'active' | 'disabled'; projects: { projectId: string; role: Role }[] }
export type OrganizationMember = OrganizationMemberUpdate & { userId: string; name: string; provider: string; providerAccountId: string }

export type OrganizationRepository = {
  list(authAccountId: string): Promise<OrganizationAccess[]>
  create(authAccountId: string, input: { name: string; slug: string }): Promise<OrganizationAccess>
  update(authAccountId: string, organizationId: string, input: { name: string; status: 'active' | 'archived' }): Promise<void>
  members(authAccountId: string, organizationId: string): Promise<OrganizationMember[]>
  updateMember(authAccountId: string, organizationId: string, userId: string, input: OrganizationMemberUpdate): Promise<void>
  invite(authAccountId: string, organizationId: string, input: OrganizationMemberUpdate & { providerAccountId: string }): Promise<{ id: string; token: string; expiresAt: string }>
  accept(authAccountId: string, token: string): Promise<{ organizationId: string }>
  invitations(authAccountId: string, organizationId: string): Promise<unknown[]>
  revokeInvitation(authAccountId: string, organizationId: string, invitationId: string): Promise<void>
  audit(authAccountId: string, organizationId: string): Promise<unknown[]>
}

export class OrganizationAccessError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, message: string) { super(message) }
}

export function createOrganizationRepository(db: TeamDbRepositoryClient): OrganizationRepository {
  async function homeContext(tx: TeamDbTransactionClient, accountId: string) {
    const [account] = await tx.query<{ user_id: string }>('SELECT user_id FROM auth_accounts WHERE id=$1', [accountId])
    const [home] = account ? await lookupTenantRoutes(tx, 'user', account.user_id) : []
    if (!home) throw new OrganizationAccessError(403, 'Authenticated account required')
    await setTenantContext(tx, home.organization_id)
  }
  async function owner(tx: TeamDbTransactionClient, authAccountId: string, organizationId: string, allowArchived = false) {
    // Serialize owner/lifecycle edits before reloading the current authority.
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`organization:${organizationId}`])
    const [row] = await tx.query<{ status: string }>(`
      SELECT organizations.status FROM organization_memberships
      JOIN organizations ON organizations.id = organization_memberships.organization_id
      JOIN users ON users.id = organization_memberships.user_id AND users.organization_id = organizations.id
      WHERE organization_memberships.auth_account_id = $1 AND organizations.id = $2
        AND organization_memberships.status = 'active' AND users.role = 'owner'
      FOR UPDATE OF organizations, organization_memberships, users
    `, [authAccountId, organizationId])
    if (!row) throw new OrganizationAccessError(403, 'Organization owner required')
    if (!allowArchived && row.status !== 'active') throw new OrganizationAccessError(403, 'Organization is archived')
  }

  async function audit(tx: TeamDbTransactionClient, authAccountId: string, organizationId: string, action: string, subjectId: string, detail: unknown = {}) {
    if (action === 'member.updated' || action === 'invitation.accepted') {
      const [actor] = await tx.query<{ user_id: string }>(
        'SELECT user_id FROM organization_memberships WHERE organization_id=$1 AND auth_account_id=$2', [organizationId, authAccountId])
      if (!actor) throw new OrganizationAccessError(403, 'Active organization membership required')
      await insertSecurityEvent(tx, { eventType: 'org_membership_changed', orgId: organizationId, actorId: actor.user_id,
        actorKind: 'session_cookie', action, result: 'allowed', reason: action, metadata: { subjectId } })
    }
    await tx.query(`INSERT INTO organization_audit_events (id, organization_id, actor_auth_account_id, action, subject_id, detail)
      VALUES ($1, $2, $3, $4, $5, $6::jsonb)`, [randomUUID(), organizationId, authAccountId, action, subjectId, JSON.stringify(detail)])
  }

  async function revokeDesktop(tx: TeamDbTransactionClient, organizationId: string, userId?: string) {
    await tx.query(`UPDATE desktop_tokens SET revoked_at = now() WHERE organization_id = $1 AND ($2::text IS NULL OR user_id = $2) AND revoked_at IS NULL`, [organizationId, userId ?? null])
    await tx.query(`UPDATE desktop_pairing_codes SET revoked_at = now() WHERE organization_id = $1 AND ($2::text IS NULL OR created_by_user_id = $2) AND revoked_at IS NULL`, [organizationId, userId ?? null])
  }

  async function checkProjects(tx: TeamDbTransactionClient, organizationId: string, projects: OrganizationMemberUpdate['projects']) {
    const ids = projects.map(p => p.projectId)
    const scoped = await tx.query<{ id: string }>('SELECT id FROM projects WHERE organization_id = $1 AND id = ANY($2::text[])', [organizationId, ids])
    if (scoped.length !== ids.length) throw new OrganizationAccessError(400, 'Project access must belong to this organization without duplicates')
  }

  return {
    async list(authAccountId) {
      return withTeamDbTransaction(db, async tx => {
        const routes = await lookupTenantRoutes(tx, 'account', authAccountId)
        const rows: OrganizationAccess[] = []
        for (const route of routes) {
          await setTenantContext(tx, route.organization_id)
          rows.push(...await tx.query<OrganizationAccess>(`
        SELECT organizations.id, organizations.name, organizations.slug, organizations.status,
          users.id AS "userId", users.role
        FROM organization_memberships
        JOIN organizations ON organizations.id = organization_memberships.organization_id
        JOIN users ON users.id = organization_memberships.user_id AND users.organization_id = organizations.id
        WHERE organization_memberships.auth_account_id = $1 AND organization_memberships.status = 'active'
        ORDER BY organizations.created_at, organizations.id
      `, [authAccountId]))
        }
        return rows
      })
    },
    async create(authAccountId, input) {
      return withTeamDbTransaction(db, async tx => {
        await homeContext(tx, authAccountId)
        const [profile] = await tx.query<{ name: string; email: string | null; avatar_url: string | null; avatar_initials: string }>(`
          SELECT users.name, users.email, users.avatar_url, users.avatar_initials
          FROM auth_accounts JOIN users ON users.id = auth_accounts.user_id WHERE auth_accounts.id = $1
        `, [authAccountId])
        if (!profile) throw new OrganizationAccessError(403, 'Authenticated account required')
        const id = `org-${randomUUID()}`
        const userId = `u-${randomUUID()}`
        await setTenantContext(tx, id)
        await tx.query('INSERT INTO organizations (id, name, slug) VALUES ($1, $2, $3)', [id, input.name, input.slug])
        await tx.query(`INSERT INTO users (id, organization_id, name, email, avatar_url, role, avatar_initials, focus)
          VALUES ($1, $2, $3, $4, $5, 'owner', $6, '')`, [userId, id, profile.name, profile.email, profile.avatar_url, profile.avatar_initials])
        await tx.query('INSERT INTO organization_memberships (auth_account_id, organization_id, user_id) VALUES ($1, $2, $3)', [authAccountId, id, userId])
        await tx.query(`INSERT INTO organization_audit_events (id, organization_id, actor_auth_account_id, action, subject_id)
          VALUES ($1, $2, $3, 'organization.created', $2)`, [randomUUID(), id, authAccountId])
        await insertSecurityEvent(tx, { eventType: 'org_membership_changed', orgId: id, actorId: userId, actorKind: 'session_cookie',
          action: 'organization.created', result: 'allowed', reason: 'Founding owner added' })
        return { ...input, id, userId, role: 'owner' as Role, status: 'active' as const }
      })
    },
    async update(authAccountId, organizationId, input) {
      await withTenantTransaction(db, organizationId, async tx => {
        await owner(tx, authAccountId, organizationId, true)
        await tx.query('UPDATE organizations SET name = $2, status = $3, updated_at = now() WHERE id = $1', [organizationId, input.name, input.status])
        if (input.status === 'archived') await revokeDesktop(tx, organizationId)
        if (input.status === 'archived') await tx.query('UPDATE organization_invitations SET revoked_at = now() WHERE organization_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL', [organizationId])
        await audit(tx, authAccountId, organizationId, `organization.${input.status === 'archived' ? 'archived' : 'updated'}`, organizationId, input)
      })
    },
    async members(authAccountId, organizationId) {
      return withTenantTransaction(db, organizationId, async tx => {
        await owner(tx, authAccountId, organizationId, true)
        return tx.query<OrganizationMember>(`SELECT users.id AS "userId", users.name, users.role, organization_memberships.status,
          auth_accounts.provider, auth_accounts.provider_account_id AS "providerAccountId",
          COALESCE((SELECT jsonb_agg(jsonb_build_object('projectId', projects.id, 'role', project_members.role))
            FROM project_members JOIN projects ON projects.id = project_members.project_id AND projects.organization_id = users.organization_id
            WHERE project_members.user_id = users.id), '[]'::jsonb) AS projects
          FROM organization_memberships JOIN users ON users.id = organization_memberships.user_id AND users.organization_id = organization_memberships.organization_id
          JOIN auth_accounts ON auth_accounts.id = organization_memberships.auth_account_id
          WHERE organization_memberships.organization_id = $1 ORDER BY users.name, users.id`, [organizationId])
      })
    },
    async updateMember(authAccountId, organizationId, userId, input) {
      await withTenantTransaction(db, organizationId, async tx => {
        await owner(tx, authAccountId, organizationId)
        const [target] = await tx.query<{ role: Role; status: string }>(`SELECT users.role, organization_memberships.status
          FROM organization_memberships JOIN users ON users.id = organization_memberships.user_id AND users.organization_id = organization_memberships.organization_id
          WHERE users.id = $1 AND users.organization_id = $2 FOR UPDATE OF users, organization_memberships`, [userId, organizationId])
        if (!target) throw new OrganizationAccessError(404, 'Organization member not found')
        if (target.role === 'owner' && target.status === 'active' && (input.role !== 'owner' || input.status !== 'active')) {
          const owners = await tx.query<{ id: string }>(`SELECT DISTINCT users.id FROM users JOIN organization_memberships ON organization_memberships.user_id = users.id
            WHERE users.organization_id = $1 AND users.role = 'owner' AND organization_memberships.status = 'active'`, [organizationId])
          if (owners.length <= 1) throw new OrganizationAccessError(409, 'Keep at least one active organization owner')
        }
        await checkProjects(tx, organizationId, input.projects)
        await tx.query('UPDATE users SET role = $3, updated_at = now() WHERE id = $1 AND organization_id = $2', [userId, organizationId, input.role])
        await tx.query('UPDATE organization_memberships SET status = $3, updated_at = now() WHERE user_id = $1 AND organization_id = $2', [userId, organizationId, input.status])
        await tx.query('DELETE FROM project_members WHERE user_id = $1 AND project_id IN (SELECT id FROM projects WHERE organization_id = $2)', [userId, organizationId])
        for (const project of input.projects) await tx.query('INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, $3)', [project.projectId, userId, project.role])
        // Tokens never gain rights from a later role change; re-pair after edits.
        await revokeDesktop(tx, organizationId, userId)
        await audit(tx, authAccountId, organizationId, 'member.updated', userId, input)
      })
    },
    async invite(authAccountId, organizationId, input) {
      return withTenantTransaction(db, organizationId, async tx => {
        await owner(tx, authAccountId, organizationId)
        await checkProjects(tx, organizationId, input.projects)
        const id = randomUUID()
        const secret = randomBytes(32).toString('base64url')
        const tokenHash = createHash('sha256').update(secret).digest('hex')
        const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1_000).toISOString()
        await tx.query(`INSERT INTO organization_invitations (id, organization_id, created_by_auth_account_id, provider_account_id, role, project_access, token_hash, expires_at)
          VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`, [id, organizationId, authAccountId, input.providerAccountId, input.role, JSON.stringify(input.projects), tokenHash, expiresAt])
        await audit(tx, authAccountId, organizationId, 'invitation.created', id, { providerAccountId: input.providerAccountId, role: input.role, projects: input.projects })
        return { id, token: `${id}.${secret}`, expiresAt }
      })
    },
    async accept(authAccountId, token) {
      const parts = token.split('.')
      if (parts.length !== 2 || !/^[a-f0-9-]{36}$/.test(parts[0]!) || !/^[A-Za-z0-9_-]{43}$/.test(parts[1]!)) throw new OrganizationAccessError(404, 'Invitation is unavailable or expired')
      const hash = createHash('sha256').update(parts[1]!).digest('hex')
      type Invitation = { organization_id: string; created_by_auth_account_id: string; provider_account_id: string; role: Role; project_access: OrganizationMemberUpdate['projects'] }
      return withTeamDbTransaction(db, async tx => {
        const lookup = `SELECT organization_id, created_by_auth_account_id, provider_account_id, role, project_access FROM organization_invitations
          WHERE id = $1 AND token_hash = $2 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > now()`
        const [destination] = await lookupTenantRoutes(tx, 'invite', parts[0]!)
        if (!destination) throw new OrganizationAccessError(404, 'Invitation is unavailable or expired')
        await setTenantContext(tx, destination.organization_id)
        const [preview] = await tx.query<Invitation>(lookup, [parts[0], hash])
        if (!preview) throw new OrganizationAccessError(404, 'Invitation is unavailable or expired')
        await homeContext(tx, authAccountId)
        const [account] = await tx.query<{ provider_account_id: string; name: string; email: string | null; avatar_url: string | null; avatar_initials: string }>(`
          SELECT auth_accounts.provider_account_id, users.name, users.email, users.avatar_url, users.avatar_initials
          FROM auth_accounts JOIN users ON users.id = auth_accounts.user_id WHERE auth_accounts.id = $1 AND provider = 'github'`, [authAccountId])
        if (!account || account.provider_account_id !== preview.provider_account_id) throw new OrganizationAccessError(403, 'Sign in with the GitHub account named in this invitation')
        await setTenantContext(tx, preview.organization_id)
        await owner(tx, preview.created_by_auth_account_id, preview.organization_id)
        const [invitation] = await tx.query<Invitation>(`${lookup} FOR UPDATE`, [parts[0], hash])
        if (!invitation) throw new OrganizationAccessError(404, 'Invitation is unavailable or expired')
        const [existing] = await tx.query<{ user_id: string }>('SELECT user_id FROM organization_memberships WHERE auth_account_id = $1 AND organization_id = $2', [authAccountId, invitation.organization_id])
        if (existing) throw new OrganizationAccessError(409, 'Membership already exists; ask an owner to change its access')
        await checkProjects(tx, invitation.organization_id, invitation.project_access)
        const userId = `u-${randomUUID()}`
        await tx.query(`INSERT INTO users (id, organization_id, name, email, avatar_url, role, avatar_initials, focus)
          VALUES ($1, $2, $3, $4, $5, $6, $7, '')`, [userId, invitation.organization_id, account.name, account.email, account.avatar_url, invitation.role, account.avatar_initials])
        await tx.query('INSERT INTO organization_memberships (auth_account_id, organization_id, user_id) VALUES ($1, $2, $3)', [authAccountId, invitation.organization_id, userId])
        for (const project of invitation.project_access) await tx.query('INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, $3)', [project.projectId, userId, project.role])
        await tx.query('UPDATE organization_invitations SET consumed_at = now() WHERE id = $1', [parts[0]])
        await audit(tx, authAccountId, invitation.organization_id, 'invitation.accepted', userId)
        return { organizationId: invitation.organization_id }
      })
    },
    async invitations(authAccountId, organizationId) {
      return withTenantTransaction(db, organizationId, async tx => {
        await owner(tx, authAccountId, organizationId, true)
        return tx.query(`SELECT id, provider_account_id AS "providerAccountId", role, project_access AS projects, expires_at AS "expiresAt", consumed_at AS "consumedAt", revoked_at AS "revokedAt"
          FROM organization_invitations WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 100`, [organizationId])
      })
    },
    async revokeInvitation(authAccountId, organizationId, invitationId) {
      await withTenantTransaction(db, organizationId, async tx => {
        await owner(tx, authAccountId, organizationId, true)
        const rows = await tx.query('UPDATE organization_invitations SET revoked_at = now() WHERE id = $1 AND organization_id = $2 AND consumed_at IS NULL RETURNING id', [invitationId, organizationId])
        if (!rows.length) throw new OrganizationAccessError(404, 'Invitation is unavailable')
        await audit(tx, authAccountId, organizationId, 'invitation.revoked', invitationId)
      })
    },
    async audit(authAccountId, organizationId) {
      return withTenantTransaction(db, organizationId, async tx => {
        await owner(tx, authAccountId, organizationId, true)
        return tx.query('SELECT id, action, subject_id AS "subjectId", detail, created_at AS "createdAt" FROM organization_audit_events WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 100', [organizationId])
      })
    },
  }
}

type QuotaRow = { orgId: string; monthlyBudgetMicroUsd: string; maxConcurrentRuns: number; warnThresholdPct: number; updatedAt: Date | string; updatedBy: string | null }
const quotaColumns = `organization_id AS "orgId", monthly_budget_micro_usd AS "monthlyBudgetMicroUsd",
  max_concurrent_runs AS "maxConcurrentRuns", warn_threshold_pct AS "warnThresholdPct", updated_at AS "updatedAt", updated_by AS "updatedBy"`

export async function readOrgQuota(tx: TeamDbTransactionClient, orgId: string, lock = false): Promise<OrgQuota> {
  const [row] = await tx.query<QuotaRow>(`SELECT ${quotaColumns} FROM org_quotas WHERE organization_id=$1${lock ? ' FOR UPDATE' : ''}`, [orgId])
  if (!row || row.orgId !== orgId || !/^[0-9]+$/.test(row.monthlyBudgetMicroUsd)) throw new Error('Organization quota unavailable')
  return { ...row, ...parseOrgQuotaUpdate({ ...row, monthlyBudgetMicroUsd: Number(row.monthlyBudgetMicroUsd) }),
    updatedAt: new Date(row.updatedAt).toISOString() }
}

export async function lockActiveProjectAccess(
  tx: TeamDbTransactionClient,
  orgId: string,
  projectId: string,
  userId: string,
) {
  if (![orgId, projectId, userId].every(isTenantIdentifier)) return false
  const [allowed] = await tx.query(
    `SELECT 1 FROM projects p
      JOIN organizations o ON o.id=p.organization_id
      JOIN users u ON u.organization_id=o.id
      JOIN organization_memberships m ON m.user_id=u.id AND m.organization_id=o.id
      WHERE o.id=$1 AND p.id=$2 AND u.id=$3 AND o.status='active' AND m.status='active'
      AND u.role IN ('owner','lead','member')
      AND (u.role='owner' OR EXISTS (SELECT 1 FROM project_members pm
        WHERE pm.project_id=p.id AND pm.user_id=u.id AND pm.role IN ('owner','lead','member') FOR SHARE OF pm))
      FOR SHARE OF p,o,u,m`,
    [orgId, projectId, userId],
  )
  return Boolean(allowed)
}

export function createTenantSecurityRepository(db: TeamDbRepositoryClient,
  activeMember: TenantSecurityRepository['activeMember']): TenantSecurityRepository {
  return {
    activeMember,
    async activeProjectAccess(orgId, projectId, userId) {
      if (![orgId, projectId, userId].every(isTenantIdentifier)) return false
      return withTenantTransaction(db, orgId, tx => lockActiveProjectAccess(tx, orgId, projectId, userId))
    },
    projectOrganization(orgId, id) {
      return withTenantTransaction(db, orgId, async tx => {
        const [project] = await tx.query<{ organization_id: string }>(
          'SELECT organization_id FROM projects WHERE id=$1 AND organization_id=$2', [id, orgId])
        if (project) return project.organization_id
        // Routing metadata can attribute a probe, but can never authorize a
        // project missing from the transaction's RLS-protected result.
        const [destination] = await lookupTenantRoutes(tx, 'project', id)
        return destination?.organization_id !== orgId ? destination?.organization_id ?? null : null
      })
    },
    desktopCredential(orgId, actorId, tokenId) {
      return withTenantTransaction(db, orgId, async tx => (await tx.query<{ projectId: string; role: Role }>(
        `SELECT project_id AS "projectId", issued_role AS role FROM desktop_tokens WHERE id=$1 AND user_id=$2
        AND organization_id=$3 AND revoked_at IS NULL AND expires_at > now()`, [tokenId, actorId, orgId]))[0] ?? null)
    },
    resourceScope(orgId, kind, id) {
      const relations = {
        work: 'SELECT project_id FROM work_requests WHERE id=$1 AND organization_id=$2',
        run: 'SELECT project_id FROM workflow_runs WHERE id=$1 AND organization_id=$2',
        gate: 'SELECT project_id FROM gate_commands WHERE id=$1 AND organization_id=$2',
        receipt: 'SELECT c.project_id FROM gate_command_receipts r JOIN gate_commands c ON c.id=r.command_id WHERE r.id=$1 AND c.organization_id=$2',
      }
      return withTenantTransaction(db, orgId, async tx => {
        const [local] = await tx.query<{ project_id: string }>(relations[kind], [id, orgId])
        if (local) return { orgId, projectId: local.project_id }
        const [destination] = await lookupTenantRoutes(tx, kind, id)
        return destination && destination.organization_id !== orgId ? { orgId: destination.organization_id, projectId: null } : null
      })
    },
    getQuota(orgId) { return withTenantTransaction(db, orgId, tx => readOrgQuota(tx, orgId)) },
    updateQuota(orgId, actorId, input) {
      const changes = parseOrgQuotaUpdate(input)
      return withTenantTransaction(db, orgId, async tx => {
        const [owner] = await tx.query(`SELECT u.id FROM users u JOIN organization_memberships m ON m.user_id=u.id AND m.organization_id=u.organization_id
          JOIN organizations o ON o.id=u.organization_id WHERE u.id=$1 AND o.id=$2 AND u.role='owner' AND m.status='active' AND o.status='active'
          FOR SHARE OF u,m,o`, [actorId, orgId])
        if (!owner) throw new OrganizationAccessError(403, 'Active organization owner required')
        await tx.query(`UPDATE org_quotas SET monthly_budget_micro_usd=$2,max_concurrent_runs=$3,warn_threshold_pct=$4,
          updated_at=now(),updated_by=$5 WHERE organization_id=$1`, [orgId, changes.monthlyBudgetMicroUsd, changes.maxConcurrentRuns, changes.warnThresholdPct, actorId])
        const row = await readOrgQuota(tx, orgId)
        await insertSecurityEvent(tx, { eventType: 'org_quota_updated', orgId, actorId, actorKind: 'session_cookie',
          action: 'org_admin', result: 'allowed', reason: 'Organization quota updated', metadata: changes })
        return row
      })
    },
    async recordSecurityEvent(event) {
      if (event.orgId === 'system:anonymous') {
        await withTeamDbTransaction(db, async tx => {
          await tx.query("SELECT set_config('app.tenant_id', 'system:anonymous', true)")
          await insertSecurityEvent(tx, event)
        })
      } else await withTenantTransaction(db, event.orgId, tx => insertSecurityEvent(tx, event))
    },
    async listSecurityEvents(orgId, filter) {
      const rows = await withTenantTransaction(db, orgId, tx => tx.query<Omit<SecurityAuditEvent, 'createdAt'> & { createdAt: Date }>(`SELECT id, organization_id AS "orgId",
        actor_id AS "actorId", actor_kind AS "actorKind", event_type AS "eventType", project_id AS "projectId",
        trace_id AS "traceId", action, result, reason, metadata_json AS metadata, created_at AS "createdAt"
        FROM security_audit_events WHERE organization_id=$1 AND ($2::text IS NULL OR event_type=$2)
        AND ($3::text IS NULL OR project_id=$3) AND ($4::text IS NULL OR result=$4)
        ORDER BY created_at DESC,id DESC LIMIT $5 OFFSET $6`, [orgId, filter.eventType ?? null, filter.projectId ?? null,
          filter.result ?? null, filter.limit, filter.offset]))
      return rows.map(row => ({ ...row, createdAt: row.createdAt.toISOString() }))
    },
  }
}
