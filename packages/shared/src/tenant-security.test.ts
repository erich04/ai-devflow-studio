import { describe, expect, it } from 'vitest'
import { parseOrgQuotaUpdate, resolveTenantMemoryBank } from './tenant-security'

describe('tenant bank identity', () => {
  const base = { orgId: 'org_A', projectId: 'p-41', userId: 'u-7' }
  it('keeps project and user scopes disjoint even when their identifiers coincide', () => {
    expect(resolveTenantMemoryBank({ ...base, scope: 'project' })).toBe('t:org_A:p:p-41')
    expect(resolveTenantMemoryBank({ ...base, scope: 'user' })).toBe('t:org_A:u:u-7')
    expect(resolveTenantMemoryBank({ ...base, orgId: 'org_B', scope: 'project' })).toBe('t:org_B:p:p-41')
  })
  it.each(['', 'a:b', '../other', 'a/b', 'a\\b', '*', ' foo', 'foo\n', '\0', 'x'.repeat(129)])('rejects invalid segment %j', value => {
    expect(() => resolveTenantMemoryBank({ ...base, orgId: value, scope: 'project' })).toThrow()
    expect(() => resolveTenantMemoryBank({ ...base, projectId: value, scope: 'project' })).toThrow()
    expect(() => resolveTenantMemoryBank({ ...base, userId: value, scope: 'user' })).toThrow()
  })
  it.each(['bank_id', 'bankId', 'requestedBankId'])('rejects the presence of %s even when empty', key => {
    expect(() => resolveTenantMemoryBank({ ...base, scope: 'user', [key]: '' })).toThrow('server assigned')
  })
})
describe('organization quota input', () => {
  it('permits explicit zero limits and rejects missing, imprecise and negative amounts', () => {
    const input = { monthlyBudgetMicroUsd: 0, maxConcurrentRuns: 0, warnThresholdPct: 80 }
    expect(parseOrgQuotaUpdate(input)).toEqual(input)
    for (const value of [-1, Infinity, Number.MAX_SAFE_INTEGER + 1, NaN, null, '1', 0.5]) {
      expect(() => parseOrgQuotaUpdate({ ...input, monthlyBudgetMicroUsd: value })).toThrow()
    }
    expect(() => parseOrgQuotaUpdate({ ...input, maxConcurrentRuns: -1 })).toThrow()
    expect(() => parseOrgQuotaUpdate({ ...input, warnThresholdPct: 101 })).toThrow()
  })
})
