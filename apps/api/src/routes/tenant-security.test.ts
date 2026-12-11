import { describe, expect, it, vi } from 'vitest'
import { projectedModelCallCost, type ModelCallQuote, type SecurityEventType } from '@ai-devflow/shared'
import { authorizeProjectAction } from '../auth/authorize-project-action'
import { createSessionCookie } from '../auth/session-cookie'
import { createSeedTeamRepository } from '../repositories/team-repository'
import { resolveApiRouteRequest } from '../server-request'

const orgId = 'org-demo'
const projectId = 'p-payments'
const secret = 'tenant-test-cookie-secret'
async function fixture() {
  const locks: string[] = []
  const repo = createSeedTeamRepository({ onBudgetLock: (scope, id) => locks.push(scope + ':' + id) })
  const owner = (await repo.resolveBrowserSession('acct-demo-u-erich'))!
  const member = (await repo.resolveBrowserSession('acct-demo-u-yu'))!
  const principal = { session: owner, authentication: { kind: 'session_cookie' as const, tokenRecordId: null } }
  const call = (method: string, path: string, body?: unknown, who = owner) => {
    const url = new URL(path, 'http://localhost')
    const cookie = createSessionCookie({ authAccountId: who.authAccountId, organizationId: who.organizationId }, secret).split(';')[0]!
    return resolveApiRouteRequest({ method, pathname: url.pathname, searchParams: url.searchParams, headers: { cookie, 'content-type': 'application/json' }, body },
      { repository: repo, sessionSecret: secret })
  }
  const audit = (eventType: SecurityEventType) => repo.security.listSecurityEvents(orgId, { eventType, limit: 100, offset: 0 })
  const other = await repo.createProject({ name: 'Other', slug: 'other', description: '', repository: 'other/repo' }, { organizationId: 'org-b', userId: 'b' })
  return { repo, owner, member, principal, call, other, audit, locks }
}

describe('tenant authorization at HTTP dispatch', () => {
  it('denies and audits cross-tenant reads, work writes, gate decisions, reservations, banks and org administration', async () => {
    const { call, other, audit } = await fixture()
    const cases = [
      ['GET', `/api/team/projects/${other.id}/work-requests`],
      ['POST', `/api/team/projects/${other.id}/work-requests`],
      ['POST', `/api/team/projects/${other.id}/gate-commands`],
      ['POST', '/api/runtime/model-calls/reserve'],
      ['GET', `/api/projects/${other.id}/memory-bank`],
      ['PUT', '/api/enforcement/policy'],
      ['PUT', '/api/organizations/org-b/quotas'],
      ['GET', '/api/organizations/org-b/security-audit'],
    ] as const
    for (const [method, path] of cases) {
      const body = path === '/api/enforcement/policy' ? { organizationPolicy: { organizationId: 'org-b' } } : { projectId: other.id }
      expect(await call(method, path, body)).toMatchObject({ status: 403, body: { error: 'CROSS_TENANT_ACCESS_DENIED' } })
    }
    const events = await audit('cross_tenant_attempt')
    expect(events).toHaveLength(cases.length)
    expect(events.every(e => e.orgId === orgId && e.actorId === 'u-erich' && e.traceId && e.result === 'denied')).toBe(true)
    expect((await audit('auth_denied')).map(e => e.traceId).sort()).toEqual(events.map(e => e.traceId).sort())
  })

  it('rechecks previously valid actors and credential records, including expiry and revocation', async () => {
    const { repo, principal, owner, call, audit } = await fixture()
    const code = await repo.createDesktopPairingCode({ projectId }, owner)
    const exchange = await call('POST', '/api/desktop/pairing/exchange', { code: code.code })
    expect(exchange?.status).toBe(201)
    const paired = exchange!.body as Awaited<ReturnType<typeof repo.exchangeDesktopPairingCode>>
    expect(await audit('login')).toEqual([expect.objectContaining({ actorId: owner.userId, actorKind: 'desktop_bearer', projectId })])
    const token = (await repo.resolveDesktopTokenSession(paired.token))!
    const desktop = { session: token.session, authentication: { kind: 'desktop_bearer' as const, tokenRecordId: token.tokenRecordId } }
    await expect(authorizeProjectAction(repo.security, desktop, projectId, 'write')).resolves.toMatchObject({ credentialKind: 'desktop_bearer' })
    await expect(authorizeProjectAction(repo.security, desktop, null, 'org_admin')).rejects.toMatchObject({ status: 403 })
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date(Date.parse(paired.expiresAt!) + 1))
      await expect(authorizeProjectAction(repo.security, desktop, projectId, 'read')).rejects.toMatchObject({ status: 401 })
    } finally { vi.useRealTimers() }
    await repo.revokeDesktopToken({ tokenId: paired.tokenId, projectId }, owner)
    await expect(authorizeProjectAction(repo.security, desktop, projectId, 'read')).rejects.toMatchObject({ status: 401 })
    vi.spyOn(repo.security, 'activeMember').mockResolvedValue(null)
    await expect(authorizeProjectAction(repo.security, principal, projectId, 'read')).rejects.toMatchObject({ status: 403 })
    await expect(authorizeProjectAction(repo.security, null, projectId, 'read')).rejects.toMatchObject({ status: 401 })
  })

  it('keeps unverified tenant claims in the anonymous audit partition', async () => {
    const { repo, owner, member, principal, audit } = await fixture()
    const demoSession = { ...owner, source: 'demo' as const }
    const header = { kind: 'development_header' as const, tokenRecordId: null }
    await expect(authorizeProjectAction(repo, { ...principal, session: demoSession }, projectId, 'read',
      { traceId: 'invalid-source' })).rejects.toMatchObject({ status: 401 })
    await expect(authorizeProjectAction(repo, { ...principal, session: { ...owner, authAccountId: '' } }, projectId, 'read',
      { traceId: 'missing-account' })).rejects.toMatchObject({ status: 401 })
    await expect(authorizeProjectAction(repo, { authentication: header, session: { ...demoSession, userId: 'unknown-user' } },
      projectId, 'read', { traceId: 'unknown-header' })).rejects.toMatchObject({ status: 403 })
    await expect(authorizeProjectAction(repo, { session: owner, authentication: { kind: 'desktop_bearer', tokenRecordId: 'unknown' } },
      projectId, 'read', { traceId: 'unknown-token', targetOrgId: 'org-b' })).rejects.toMatchObject({ status: 401 })

    const anonymous = await repo.security.listSecurityEvents('system:anonymous', { eventType: 'auth_denied', limit: 10, offset: 0 })
    expect(anonymous.map(event => event.traceId).sort()).toEqual(['invalid-source', 'missing-account', 'unknown-header', 'unknown-token'])
    expect(anonymous.every(event => event.actorId === null && event.actorKind === 'anonymous')).toBe(true)
    expect(await audit('auth_denied')).toEqual([])
    expect(await audit('cross_tenant_attempt')).toEqual([])

    await expect(authorizeProjectAction(repo, { authentication: header, session: { ...member, source: 'demo' } },
      null, 'org_admin')).rejects.toMatchObject({ status: 403 })
    expect(await audit('auth_denied')).toEqual([expect.objectContaining({ actorId: member.userId, actorKind: 'development_header' })])
  })

  it('lets archived organizations inspect records and revoke invitations while blocking active-only mutations', async () => {
    const { repo, owner, member, call } = await fixture()
    const resolveSession = repo.resolveBrowserSession.bind(repo)
    vi.spyOn(repo, 'resolveBrowserSession').mockImplementation(async (...args) => {
      const session = await resolveSession(...args)
      return session && { ...session, organizationStatus: 'archived' }
    })
    const store = repo.organizations = {
      list: vi.fn(), create: vi.fn(), update: vi.fn(), members: vi.fn(), updateMember: vi.fn(), invite: vi.fn(), audit: vi.fn(),
      invitations: vi.fn(async () => [{ id: 'invite-1' }]), revokeInvitation: vi.fn(),
      accept: vi.fn(async () => ({ organizationId: 'org-b' })),
    }
    const base = `/api/organizations/${orgId}`
    expect(await call('GET', base + '/invitations')).toMatchObject({ status: 200, body: { invitations: [{ id: 'invite-1' }] } })
    expect(store.invitations).toHaveBeenCalledWith(owner.authAccountId, orgId)
    expect(await call('POST', base + '/invitations/invite-1/revoke', {})).toMatchObject({ status: 200, body: { revoked: true } })
    expect(store.revokeInvitation).toHaveBeenCalledWith(owner.authAccountId, orgId, 'invite-1')
    expect(await call('GET', base + '/security-audit')).toMatchObject({ status: 200, body: { events: [] } })
    expect(await call('GET', base + '/quotas')).toMatchObject({ status: 200, body: { orgId } })
    expect(await call('POST', '/api/organizations/invitations/accept', { token: 'invited-to-b' }, member))
      .toMatchObject({ status: 200, body: { organizationId: 'org-b' } })
    expect(store.accept).toHaveBeenCalledWith(member.authAccountId, 'invited-to-b')

    const membership = { role: 'member', status: 'active', projects: [] }
    const updateQuota = vi.spyOn(repo.security, 'updateQuota')
    for (const [method, suffix, payload] of [
      ['POST', '/invitations', { ...membership, providerAccountId: '1234' }],
      ['PUT', '/members/' + member.userId, membership],
      ['PUT', '/quotas', { monthlyBudgetMicroUsd: 100, maxConcurrentRuns: 1, warnThresholdPct: 80 }],
    ] as const) {
      expect(await call(method, base + suffix, payload)).toMatchObject({ status: 403 })
    }
    expect(store.invite).not.toHaveBeenCalled()
    expect(store.updateMember).not.toHaveBeenCalled()
    expect(updateQuota).not.toHaveBeenCalled()
    expect(await call('GET', base + '/security-audit', undefined, member)).toMatchObject({ status: 403 })
    expect(await call('GET', '/api/organizations/org-b/quotas')).toMatchObject({ status: 403 })
  })

  it('caps read-only principals and confines quota and audit administration to owners', async () => {
    const { call, principal, repo, member } = await fixture()
    const viewer = structuredClone(principal)
    Reflect.set(viewer.session, 'role', 'viewer')
    await expect(authorizeProjectAction(repo.security, viewer, projectId, 'read')).resolves.toMatchObject({ role: 'viewer' })
    for (const action of ['gate_decide','budget_write','write','org_admin'] as const) {
      await expect(authorizeProjectAction(repo.security, viewer, projectId, action)).rejects.toMatchObject({ status: 403 })
    }
    for (const [method, suffix] of [['GET','quotas'], ['PUT','quotas'], ['GET','security-audit']] as const) {
      expect(await call(method, `/api/organizations/${orgId}/${suffix}`, {}, member)).toMatchObject({ status: 403 })
    }
  })

  it('derives memory banks from the authenticated actor and rejects query and body overrides', async () => {
    const { call, audit } = await fixture()
    const endpoint = `/api/projects/${projectId}/memory-bank`
    expect(await call('GET', endpoint)).toMatchObject({ body: { bankId: 't:org-demo:p:p-payments' } })
    expect(await call('POST', endpoint, { scope: 'user' })).toMatchObject({ body: { bankId: 't:org-demo:u:u-erich' } })
    for (const name of ['bank_id', 'bankId', 'orgId', 'userId']) {
      expect(await call('POST', endpoint, { [name]: 'foreign' })).toMatchObject({ status: 400 })
      expect(await call('GET', endpoint + '?' + name + '=')).toMatchObject({ status: 400 })
    }
    for (const body of [{ nested: { bank_id: 'other' } }, ['user'], { scope: '../project' }, { scope: null }]) {
      expect(await call('POST', endpoint, body)).toMatchObject({ status: 400 })
    }
    expect(await call('POST', endpoint + '?scope=project', { scope: 'user' })).toMatchObject({ status: 400 })
    expect(await call('GET', endpoint + '?scope=user&scope=project')).toMatchObject({ status: 400 })
    expect(await audit('memory_bank_resolved')).toHaveLength(2)
    expect(await audit('memory_bank_rejected')).toHaveLength(14)
  })

  it('paginates immutable tenant snapshots with identical timestamps and filters', async () => {
    const { repo, call } = await fixture()
    const endpoint = `/api/organizations/${orgId}/security-audit`
    vi.useFakeTimers()
    try {
      for (const id of ['a','b','c','foreign']) await repo.security.recordSecurityEvent({
        orgId: id === 'foreign' ? 'org-b' : orgId, actorId: 'actor', actorKind: 'session_cookie', projectId,
        action: 'write', eventType: 'auth_denied', result: 'denied', reason: 'Denied', metadata: { id },
      })
    } finally { vi.useRealTimers() }
    const filter = '?eventType=auth_denied&result=denied&projectId=p-payments'
    const rows = (await repo.security.listSecurityEvents(orgId, { limit: 10, offset: 0 })).map(e => e.id)
    expect(rows).toHaveLength(3)
    expect(rows).toEqual([...rows].sort().reverse())
    const first = await call('GET', endpoint + filter + '&limit=2')
    const page = (first!.body as { events: { id: string; metadata: { id: string } }[] }).events
    expect(page.map(e => e.id)).toEqual(rows.slice(0, 2))
    page[0]!.metadata.id = 'changed'
    expect(await call('GET', endpoint + filter + '&limit=2&offset=2')).toMatchObject({ body: { events: [{ id: rows[2] }] } })
    const next = await call('GET', endpoint + filter)
    expect(JSON.stringify(next)).not.toMatch(/foreign|changed/)
    expect(await call('GET', endpoint + '?limit=999')).toMatchObject({ status: 400 })
  })
})

describe('org reservation admission', () => {
  it('serializes across projects, warns at the threshold, releases on settlement and fails closed on a missing quota', async () => {
    const { repo, owner, call, audit, locks } = await fixture()
    const quote: ModelCallQuote = { id: 'first', projectId, providerId: 'deepseek', billingProvider: 'deepseek', model: 'deepseek-flash',
      inputTokens: 1000, maxOutputTokens: 1000, createdAt: new Date().toISOString() }
    const cap = Math.ceil(projectedModelCallCost(quote)! * 1_000_000)
    const limits = { monthlyBudgetMicroUsd: cap, maxConcurrentRuns: 1, warnThresholdPct: 80 }
    const endpoint = `/api/organizations/${orgId}/quotas`
    expect(await call('PUT', endpoint, limits)).toMatchObject({ status: 200, body: limits })
    expect(await call('GET', endpoint)).toMatchObject({ status: 200, body: limits })
    for (const id of [projectId, 'p-admin']) await repo.saveRuntimeBudgetPolicy({ projectId: id, enabled: false, monthlyLimitUsd: 10,
      warningThresholdUsd: 8, currency: 'USD', updatedAt: quote.createdAt }, owner)
    locks.length = 0
    const [first, second] = await Promise.all([repo.reserveModelCall(quote, owner),
      repo.reserveModelCall({ ...quote, id: 'second', projectId: 'p-admin' }, owner)])
    expect(first).toMatchObject({ accepted: true, orgQuota: { warning: true } })
    expect(second).toMatchObject({ accepted: false, orgQuota: { reason: 'concurrency' } })
    expect(locks.slice(0, 3)).toEqual(['org:org-demo', 'project:p-payments', 'task:$project'])
    await call('PUT', endpoint, { ...limits, maxConcurrentRuns: 2 })
    expect(await repo.reserveModelCall({ ...quote, id: 'over', projectId: 'p-admin' }, owner)).toMatchObject({
      accepted: false, orgQuota: { reason: 'monthly_budget' },
    })
    await repo.settleModelCall({ id: 'first', projectId, state: 'not_sent' }, owner)
    expect((await repo.reserveModelCall({ ...quote, id: 'next' }, owner)).accepted).toBe(true)
    vi.spyOn(repo.security, 'getQuota').mockRejectedValue(new Error('quota storage unavailable'))
    expect(await repo.reserveModelCall({ ...quote, id: 'unavailable' }, owner)).toMatchObject({ accepted: false, orgQuota: { reason: 'quota_unavailable' } })
    expect((await audit('quota_blocked')).map(e => e.reason).sort()).toEqual(['concurrency', 'monthly_budget', 'quota_unavailable'])
    expect(await audit('org_quota_updated')).toHaveLength(2)
  })
})
