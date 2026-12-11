/** Identifiers are segments, never client-selected paths or Hindsight bank names. */
export function isTenantIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[^a-zA-Z0-9_-]/u.test(value)
}

export function resolveTenantMemoryBank(input: {
  orgId: string
  projectId?: string
  userId?: string
  scope: 'project' | 'user'
  requestedBankId?: unknown
  bankId?: unknown
  bank_id?: unknown
}): string {
  if (['requestedBankId', 'bankId', 'bank_id'].some(key => Object.hasOwn(input, key))) throw new Error('Bank IDs are server assigned')
  if (!isTenantIdentifier(input.orgId) || !['project', 'user'].includes(input.scope)) throw new Error('Invalid memory bank scope')
  const segment = input.scope === 'project' ? input.projectId : input.userId
  if ((input.projectId !== undefined && !isTenantIdentifier(input.projectId)) ||
      (input.userId !== undefined && !isTenantIdentifier(input.userId)) || !isTenantIdentifier(segment)) throw new Error('Invalid memory bank identifier')
  return `t:${input.orgId}:${input.scope === 'project' ? 'p' : 'u'}:${segment}`
}

export type OrgQuotaUpdateInput = {
  monthlyBudgetMicroUsd: number
  maxConcurrentRuns: number
  warnThresholdPct: number
}
export type OrgQuota = OrgQuotaUpdateInput & { orgId: string; updatedBy: string | null; updatedAt: string }
export type OrgQuotaUsageSnapshot = { monthlySpendMicroUsd: number; activeReservations: number }
export type OrgQuotaDecision = {
  reason: 'allowed' | 'monthly_budget' | 'concurrency' | 'quota_unavailable'
  warning: boolean
}

export function parseOrgQuotaUpdate(value: unknown): OrgQuotaUpdateInput {
  const input = value as Partial<OrgQuotaUpdateInput> | null
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid organization quota')
  const { monthlyBudgetMicroUsd, maxConcurrentRuns, warnThresholdPct } = input
  const integer = (n: unknown, min: number, max: number): n is number =>
    typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max
  if (!integer(monthlyBudgetMicroUsd, 0, Number.MAX_SAFE_INTEGER) || !integer(maxConcurrentRuns, 0, 2147483647) ||
      !integer(warnThresholdPct, 1, 100)) throw new Error('Invalid organization quota')
  return { monthlyBudgetMicroUsd, maxConcurrentRuns, warnThresholdPct }
}

export const securityEventTypes = ['login', 'auth_denied', 'cross_tenant_attempt', 'gate_decision', 'quota_blocked',
  'org_membership_changed', 'org_quota_updated', 'memory_bank_resolved', 'memory_bank_rejected', 'github_webhook_received'] as const
export type SecurityEventType = typeof securityEventTypes[number]
export const securityResults = ['allowed', 'denied', 'blocked', 'error'] as const
export type SecurityAuditInput = {
  eventType: SecurityEventType
  orgId: string
  actorId: string | null
  actorKind: string
  projectId?: string | null
  traceId?: string
  action: string
  result: typeof securityResults[number]
  reason: string
  metadata?: Record<string, string | number | boolean | null>
}
export type SecurityAuditEvent = SecurityAuditInput & { id: string; createdAt: string }
export type SecurityAuditFilter = { eventType?: SecurityEventType; projectId?: string; result?: SecurityAuditInput['result']; offset: number; limit: number }
