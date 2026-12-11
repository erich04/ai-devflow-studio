import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CloudExecutionJobsPanel } from './CloudExecutionJobsPanel'

const props = { orgId: 'org', projectId: 'p', projectName: '搜索服务' }
const job = { id: 'job-81', orgId: 'org', projectId: 'p', executorKind: 'command', sandboxMode: 'docker', status: 'leased',
  leaseEpoch: 2, attemptCount: 2, maxAttempts: 3, leaseOwner: 'worker-a', inputDigest: '1234567890abcdef'.repeat(4), updatedAt: '2026-12-10T12:00:00Z' }
const event = { id: 'e1', jobId: job.id, orgId: 'org', eventType: 'fenced_rejection', leaseEpoch: 1,
  workerId: 'worker-b', detail: {}, createdAt: job.updatedAt }

function mockApi(handle?: (url: URL, init: RequestInit) => Response | Promise<Response> | undefined) {
  const fetcher = vi.fn(async (path: string, init: RequestInit) => {
    const url = new URL(path, 'https://web.example')
    const response = handle?.(url, init)
    if (response) return response
    if (url.pathname === '/api/worker/jobs' && init.method === 'GET') return Response.json({ jobs: [job] })
    if (url.pathname === '/api/worker/jobs/job-81/events') return Response.json({ events: [event] })
    throw new Error('Unexpected API call')
  })
  vi.stubGlobal('fetch', fetcher)
  return fetcher
}

afterEach(() => vi.unstubAllGlobals())

describe('cloud execution queue', () => {
  it('renders all lease fields, fetches events only on expansion and scopes the status filter', async () => {
    const fetcher = mockApi(url => url.searchParams.get('status') ? Response.json({ jobs: [] }) : undefined)
    render(<CloudExecutionJobsPanel {...props} />)
    const expand = await screen.findByRole('button', { name: job.id })
    const row = within(screen.getByRole('row', { name: /job-81/ }))
    for (const value of ['command', 'docker', 'leased', '2', '2 / 3', 'worker-a', '1234567890ab']) {
      expect(row.getByText(value)).toBeVisible()
    }
    expect(row.getByRole('time')).toHaveAttribute('datetime', job.updatedAt)
    expect(fetcher).toHaveBeenCalledTimes(1)
    fireEvent.click(expand)
    expect(await screen.findByText('fenced_rejection')).toBeVisible()
    expect(screen.getByText('worker-b')).toBeVisible()
    expect(expand).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(expand)
    expect(screen.queryByText('fenced_rejection')).toBeNull()
    fireEvent.change(screen.getByLabelText('任务状态'), { target: { value: 'failed_timeout' } })
    expect(await screen.findByText('当前筛选条件下暂无任务。')).toBeVisible()
    expect(fetcher.mock.calls.at(-1)?.[0]).toBe('/api/worker/jobs?projectId=p&status=failed_timeout&limit=21&offset=0')
  })

  it('validates argv, preserves argument boundaries, and retries with the original key', async () => {
    const bodies: Record<string, unknown>[] = []
    const fetcher = mockApi((_url, init) => {
      if (init.method === 'POST') {
        const body = JSON.parse(String(init.body))
        bodies.push(body)
        const created = bodies.length === 1
        return Response.json({ job: { ...job, ...body }, created }, { status: created ? 201 : 200 })
      }
    })
    render(<CloudExecutionJobsPanel {...props} />)
    await screen.findByRole('button', { name: job.id })
    const command = screen.getByLabelText('命令参数（JSON argv）')
    const submit = screen.getByRole('button', { name: '派发任务' })
    fireEvent.change(command, { target: { value: 'echo hello' } })
    fireEvent.click(submit)
    expect(await screen.findByRole('alert')).toHaveTextContent('JSON 字符串数组')
    expect(bodies).toHaveLength(0)
    fireEvent.change(command, { target: { value: '["echo","hello world",""]' } })
    fireEvent.change(screen.getByLabelText('沙箱模式'), { target: { value: 'local_readonly' } })
    fireEvent.change(screen.getByLabelText('最大尝试次数'), { target: { value: '2' } })
    const key = screen.getByText(/^web-[0-9a-f]+$/).textContent
    fireEvent.click(submit)
    expect(await screen.findByText('已创建任务 · job-81')).toBeVisible()
    fireEvent.click(submit)
    expect(await screen.findByText(/已复用现有任务/)).toBeVisible()
    const expected = { orgId: 'org', projectId: 'p', executorKind: 'command', sandboxMode: 'local_readonly', idempotencyKey: key,
      payload: { argv: ['echo', 'hello world', ''] }, maxAttempts: 2 }
    expect(bodies).toEqual([expected, expected])
    expect(fetcher.mock.calls.filter(([, init]) => init.method === 'GET')).toHaveLength(3)
    fireEvent.change(screen.getByLabelText('执行器'), { target: { value: 'native' } })
    fireEvent.change(screen.getByLabelText(/任务说明/), { target: { value: '  读取运行摘要  ' } })
    fireEvent.change(screen.getByLabelText('最大尝试次数'), { target: { value: '' } })
    const editedKey = screen.getByText(/^web-[0-9a-f]+$/).textContent
    expect(editedKey).not.toBe(key)
    fireEvent.click(screen.getByRole('button', { name: '重新生成键' }))
    const newKey = screen.getByText(/^web-[0-9a-f]+$/).textContent
    expect(newKey).not.toBe(editedKey)
    fireEvent.click(submit)
    await waitFor(() => expect(bodies).toHaveLength(3))
    expect(bodies[2]).toEqual({ orgId: 'org', projectId: 'p', executorKind: 'native', sandboxMode: 'local_readonly',
      idempotencyKey: newKey, payload: { task: '读取运行摘要' } })
  })

  it.each([404, 503])('offers manual recovery after a %s without losing the enqueue form', async status => {
    let available = false
    mockApi(() => available ? Response.json({ jobs: [] }) : new Response(null, { status }))
    render(<CloudExecutionJobsPanel {...props} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('队列列表暂不可用')
    expect(screen.getByRole('button', { name: '派发任务' })).toBeEnabled()
    available = true
    fireEvent.click(screen.getByRole('button', { name: '刷新队列' }))
    expect(await screen.findByText('当前筛选条件下暂无任务。')).toBeVisible()
  })

  it('refreshes on named SSE events, closes old streams on project changes and falls back on error', async () => {
    const streams: FakeSource[] = []
    class FakeSource extends EventTarget {
      onopen?: () => void
      onerror?: () => void
      close = vi.fn()
      constructor(readonly url: string, readonly options: EventSourceInit) { super(); streams.push(this) }
    }
    vi.stubGlobal('EventSource', FakeSource)
    const fetcher = mockApi(url => url.searchParams.get('projectId') === 'project b' ? Response.json({ jobs: [] }) : undefined)
    const callback = vi.fn()
    const view = render(<CloudExecutionJobsPanel {...props} onLiveEvent={callback} />)
    await screen.findByRole('button', { name: job.id })
    const first = streams[0]!
    expect(first.url).toBe('/api/events/stream?projectId=p')
    expect(first.options.withCredentials).toBe(true)
    act(() => first.onopen?.())
    expect(screen.getByText('实时连接')).toBeVisible()
    const types = ['execution_job.updated', 'security_audit.recorded', 'work_request.created']
    for (const type of types) {
      await act(async () => { first.dispatchEvent(new Event(type)) })
      expect(callback).toHaveBeenLastCalledWith(type)
    }
    expect(fetcher).toHaveBeenCalledTimes(4)
    view.rerender(<CloudExecutionJobsPanel {...props} projectId="project b" onLiveEvent={callback} />)
    expect(await screen.findByText('当前筛选条件下暂无任务。')).toBeVisible()
    expect(first.close).toHaveBeenCalledOnce()
    expect(streams[1]?.url).toBe('/api/events/stream?projectId=project+b')
    act(() => first.dispatchEvent(new Event(types[0]!)))
    expect(callback).toHaveBeenCalledTimes(3)
    act(() => streams[1]?.onerror?.())
    expect(screen.getByText('手动刷新')).toBeVisible()
    expect(streams[1]?.close).toHaveBeenCalledOnce()
    view.rerender(<CloudExecutionJobsPanel {...props} onLiveEvent={callback} />)
    await screen.findByRole('button', { name: job.id })
    view.unmount()
    expect(streams[2]?.close).toHaveBeenCalledOnce()
  })

  it('renders on the server without EventSource and supports manual use when the constructor fails', async () => {
    vi.stubGlobal('EventSource', undefined)
    const fetcher = mockApi()
    expect(renderToStaticMarkup(<CloudExecutionJobsPanel {...props} />)).toContain('手动刷新')
    expect(fetcher).not.toHaveBeenCalled()
    vi.stubGlobal('EventSource', class { constructor() { throw new Error('unavailable') } })
    render(<CloudExecutionJobsPanel {...props} />)
    expect(await screen.findByRole('button', { name: job.id })).toBeVisible()
    expect(screen.getByText('手动刷新')).toBeVisible()
  })
})
