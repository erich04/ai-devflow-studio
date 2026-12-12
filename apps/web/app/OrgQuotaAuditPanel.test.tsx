import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OrgQuotaAuditPanel } from './OrgQuotaAuditPanel'

const props = { orgId: 'org', isOwner: true, projects: [{ id: 'p', name: '项目甲' }, { id: 'b', name: '项目乙' }] }
const quota = { orgId: 'org', monthlyBudgetMicroUsd: 19990000, maxConcurrentRuns: 8, warnThresholdPct: 85,
  updatedBy: 'alice', updatedAt: '2026-12-10T12:00:00Z' }
const auditEvent = { id: 'a', orgId: 'org', eventType: 'auth_denied', result: 'denied', actorKind: 'session_cookie', actorId: 'alice',
  projectId: 'p', traceId: 'trace-1', reason: '<img src=x onerror=alert(1)>', createdAt: quota.updatedAt }

function mockApi(handle?: (url: URL, init: RequestInit) => Response | Promise<Response> | undefined) {
  const fetcher = vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input, 'https://web.example')
    const response = handle?.(url, init)
    if (response) return response
    if (url.pathname.endsWith('/quotas')) return Response.json(quota)
    if (url.pathname.endsWith('/security-audit')) return Response.json({ events: [auditEvent], limit: 21, offset: 0 })
    throw new Error('Unexpected API request')
  })
  vi.stubGlobal('fetch', fetcher)
  return fetcher
}
afterEach(() => vi.unstubAllGlobals())

describe('organization governance', () => {
  it('shows quota metadata, validates precision, saves all three fields, and refreshes the audit stream', async () => {
    let saved = false
    const fetcher = mockApi((url, init) => {
      if (init.method === 'PUT') {
        saved = true
        return Response.json({ ...quota, ...JSON.parse(String(init.body)), updatedBy: 'owner-b' })
      }
      if (saved && url.pathname.endsWith('/security-audit')) {
        return Response.json({ events: [{ ...auditEvent, eventType: 'org_quota_updated', reason: '组织配额已更新' }] })
      }
    })
    render(<OrgQuotaAuditPanel {...props} />)
    expect(await screen.findByText('$19.99')).toBeVisible()
    expect(within(screen.getByRole('region', { name: '组织配额' })).getByText(/alice/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '编辑配额' }))
    fireEvent.change(screen.getByLabelText('月度预算（USD）'), { target: { value: '0.0000001' } })
    fireEvent.click(screen.getByRole('button', { name: '保存配额' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('最多可有六位小数')
    expect(fetcher.mock.calls.some(([, init]) => init.method === 'PUT')).toBe(false)
    fireEvent.change(screen.getByLabelText('月度预算（USD）'), { target: { value: '0.000001' } })
    fireEvent.change(screen.getByLabelText('最大并发数'), { target: { value: '0' } })
    fireEvent.change(screen.getByLabelText('预警比例（%）'), { target: { value: '100' } })
    fireEvent.click(screen.getByRole('button', { name: '保存配额' }))
    expect(await screen.findByText('$0.000001')).toBeVisible()
    expect(screen.getByRole('status')).toHaveTextContent('配额已保存')
    expect(screen.getByText(/owner-b/)).toBeVisible()
    expect(fetcher).toHaveBeenCalledWith('/api/organizations/org/quotas', expect.objectContaining({ method: 'PUT',
      body: JSON.stringify({ monthlyBudgetMicroUsd: 1, maxConcurrentRuns: 0, warnThresholdPct: 100 }) }))
    expect(await screen.findByText('组织配额已更新')).toBeVisible()
    expect(fetcher.mock.calls.filter(([url]) => url.includes('security-audit'))).toHaveLength(2)
  })

  it('restricts protected reads for members and shows server-resolved bank IDs for the selected project', async () => {
    const fetcher = mockApi(url => {
      const scope = url.searchParams.get('scope')
      return Response.json({ orgId: 'org', projectId: 'p', scope, bankId: scope === 'project' ? 't:org:p:p' : 't:org:u:alice' })
    })
    render(<OrgQuotaAuditPanel {...props} isOwner={false} />)
    expect(fetcher).not.toHaveBeenCalled()
    expect(screen.getByText('只读')).toBeVisible()
    fireEvent.change(screen.getByLabelText('选择记忆库项目'), { target: { value: 'p' } })
    expect(await screen.findByText('t:org:u:alice')).toBeVisible()
    expect(screen.getByText('t:org:p:p')).toBeVisible()
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/projects/p/memory-bank?scope=project', '/api/projects/p/memory-bank?scope=user'])
  })

  it('does not expose late bank responses from a previous project', async () => {
    let complete!: () => void
    const pending = new Promise<void>(resolve => { complete = resolve })
    mockApi(async url => {
      const projectId = url.pathname.split('/')[3]
      const scope = url.searchParams.get('scope')
      if (projectId === 'p') await pending
      return Response.json({ orgId: 'org', projectId, scope, bankId: projectId + '-' + scope })
    })
    render(<OrgQuotaAuditPanel {...props} isOwner={false} />)
    const select = screen.getByLabelText('选择记忆库项目')
    fireEvent.change(select, { target: { value: 'p' } })
    fireEvent.change(select, { target: { value: 'b' } })
    expect(await screen.findByText('b-project')).toBeVisible()
    await act(async () => complete())
    expect(screen.queryByText('p-project')).toBeNull()
  })

  it('retains the quota draft after a 403, permits retry, and respects the archived state', async () => {
    let reject = true
    mockApi((_url, init) => {
      if (init.method === 'PUT') return reject ? new Response(null, { status: 403 }) :
        Response.json({ ...quota, ...JSON.parse(String(init.body)) })
    })
    const view = render(<OrgQuotaAuditPanel {...props} />)
    fireEvent.click(await screen.findByRole('button', { name: '编辑配额' }))
    fireEvent.change(screen.getByLabelText('月度预算（USD）'), { target: { value: '12.34' } })
    fireEvent.click(screen.getByRole('button', { name: '保存配额' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('保存请求被拒绝（403）')
    expect(screen.getByRole('button', { name: '取消' })).toBeEnabled()
    expect(screen.getByLabelText('月度预算（USD）')).toHaveValue('12.34')
    reject = false
    fireEvent.click(screen.getByRole('button', { name: '保存配额' }))
    expect(await screen.findByText('$12.34')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    view.rerender(<OrgQuotaAuditPanel {...props} archived />)
    expect(screen.getByText('只读')).toBeVisible()
    expect(screen.queryByRole('button', { name: '编辑配额' })).toBeNull()
  })

  it.each([
    { name: 'selected project removed', remaining: props.projects.slice(1) },
    { name: 'organization archived', remaining: [] },
  ])('clears the missing project and offset before the next audit request ($name)', async ({ remaining }) => {
    const fetcher = mockApi(url => {
      if (!url.pathname.endsWith('/security-audit')) return
      const filtered = url.searchParams.has('projectId')
      const count = filtered && url.searchParams.get('offset') === '0' ? 21 : 1
      return Response.json({ events: Array.from({ length: count }, (_, i) => ({
        ...auditEvent, id: String(i), reason: filtered ? '项目记录' : '全组织记录',
      })) })
    })
    const view = render(<OrgQuotaAuditPanel {...props} />)
    const audit = within(screen.getByRole('region', { name: '不可删安全审计流' }))
    fireEvent.change(audit.getByLabelText('审计结果'), { target: { value: 'denied' } })
    fireEvent.change(audit.getByLabelText('审计项目'), { target: { value: 'p' } })
    await audit.findByRole('table')
    fireEvent.click(audit.getByRole('button', { name: '下一页' }))
    expect(await audit.findByText('项目记录')).toBeVisible()
    expect(audit.getByText('第 2 页')).toBeVisible()
    fetcher.mockClear()
    view.rerender(<OrgQuotaAuditPanel {...props} archived={!remaining.length} projects={remaining} />)
    expect(await audit.findByText('全组织记录')).toBeVisible()
    expect(audit.getByText('第 1 页')).toBeVisible()
    const unfiltered = '/api/organizations/org/security-audit?result=denied&limit=21&offset=0'
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([unfiltered])
    view.rerender(<OrgQuotaAuditPanel {...props} />)
    expect(audit.getByLabelText('审计项目')).toHaveValue('')
    fireEvent.click(audit.getByRole('button', { name: '刷新审计记录' }))
    await waitFor(() => expect(fetcher.mock.calls.map(([url]) => url)).toEqual([unfiltered, unfiltered]))
  })

  it('renders audit text safely, filters with shared enum values, and resets pagination on filter changes', async () => {
    const fetcher = mockApi(url => {
      if (url.pathname.endsWith('/security-audit')) {
        const n = url.searchParams.get('offset') === '0' ? 21 : 1
        return Response.json({ events: Array.from({ length: n }, (_, i) => ({ ...auditEvent, id: String(i) })) })
      }
    })
    render(<OrgQuotaAuditPanel {...props} />)
    const region = within(screen.getByRole('region', { name: '不可删安全审计流' }))
    const table = await region.findByRole('table')
    expect(within(table).getAllByRole('row')).toHaveLength(21)
    expect(within(table).getAllByText(auditEvent.reason)).toHaveLength(20)
    expect(table.querySelector('img')).toBeNull()
    expect(region.getByText(/Postgres 仅追加/)).toBeVisible()
    fireEvent.click(region.getByRole('button', { name: '下一页' }))
    await waitFor(() => expect(within(region.getByRole('table')).getAllByRole('row')).toHaveLength(2))
    expect(region.getByRole('button', { name: '下一页' })).toBeDisabled()
    expect(region.getByRole('button', { name: '上一页' })).toBeEnabled()
    for (const [label, value] of [['事件类型', 'login'], ['审计结果', 'denied'], ['审计项目', 'p']] as const) {
      fireEvent.change(region.getByLabelText(label), { target: { value } })
    }
    await region.findByRole('table')
    expect(region.getByRole('button', { name: '上一页' })).toBeDisabled()
    expect(fetcher.mock.calls.at(-1)?.[0]).toBe('/api/organizations/org/security-audit?eventType=login&projectId=p&result=denied&limit=21&offset=0')
  })
})

it('handles denied reads with explicit messages and recovers the audit via manual refresh', async () => {
  let denied = true
  mockApi(() => denied ? new Response(null, { status: 403 }) : undefined)
  render(<OrgQuotaAuditPanel {...props} />)
  expect(await screen.findByText('当前账号没有读取配额的权限。')).toBeVisible()
  expect(await screen.findByText('当前账号没有读取安全审计的权限。')).toBeVisible()
  expect(screen.queryByRole('button', { name: '编辑配额' })).toBeNull()
  denied = false
  fireEvent.click(screen.getByRole('button', { name: '刷新审计记录' }))
  expect(await screen.findByRole('table', { name: '安全审计记录' })).toBeVisible()
})
