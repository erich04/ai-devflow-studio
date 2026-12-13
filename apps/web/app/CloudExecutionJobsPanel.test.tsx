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

function mockStreams() {
  const streams: FakeSource[] = []
  class FakeSource extends EventTarget {
    onopen?: () => void
    onerror?: () => void
    close = vi.fn()
    constructor(readonly url: string, readonly options: EventSourceInit) { super(); streams.push(this) }
  }
  vi.stubGlobal('EventSource', FakeSource)
  return streams
}

afterEach(() => vi.unstubAllGlobals())

describe('cloud execution queue', () => {
  it('displays scoped measurements on demand and distinguishes missing samples from zero', async () => {
    mockApi(url => url.pathname === '/api/worker/jobs/usage' && url.searchParams.get('projectId') === 'p'
      ? Response.json({ orgId:'org', projectId:'p', scope:'self', truncated:true, limit:1000, members:[
        {userId:'member-1', attempts:2, incomplete:1, cpuUsec:1250000, memoryPeakBytes:2097152, elapsedMs:4400, warmStarts:1},
      ] }) : undefined)
    render(<CloudExecutionJobsPanel {...props} />)
    fireEvent.click(await screen.findByRole('button', { name:'查看资源用量' }))
    expect(await screen.findByText('我的资源用量')).toBeVisible()
    expect(screen.getByText(/仅显示最近 1000 次/)).toBeVisible()
    expect(screen.getByText('1.250 s')).toBeVisible()
    expect(screen.getByText('2.0 MiB')).toBeVisible()
    expect(screen.getByText('1 次采样不完整')).toBeVisible()
  })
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
    fireEvent.change(screen.getByLabelText('最大尝试次数'), { target: { value: '2' } })
    const key = screen.getByText(/^web-[0-9a-f]+$/).textContent
    fireEvent.click(submit)
    expect(await screen.findByText('已创建任务 · job-81')).toBeVisible()
    fireEvent.click(submit)
    expect(await screen.findByText(/已复用现有任务/)).toBeVisible()
    const expected = { orgId: 'org', projectId: 'p', executorKind: 'command', sandboxMode: 'docker', idempotencyKey: key,
      payload: { argv: ['echo', 'hello world', ''] }, maxAttempts: 2 }
    expect(bodies).toEqual([expected, expected])
    await waitFor(() => expect(fetcher.mock.calls.filter(([, init]) => init.method === 'GET')).toHaveLength(3))
    fireEvent.change(screen.getByLabelText('执行器'), { target: { value: 'native' } })
    fireEvent.change(screen.getByLabelText('沙箱模式'), { target: { value: 'local_readonly' } })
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
      idempotencyKey: newKey, payload: { prompt: '读取运行摘要' } })
  })

  it('offers commands supported by the selected sandbox and keeps the draft across switches', async () => {
    mockApi()
    render(<CloudExecutionJobsPanel {...props} />)
    await screen.findByRole('button', { name: job.id })
    const command = screen.getByLabelText('命令参数（JSON argv）')
    expect(command).toHaveAttribute('placeholder', '["node", "--version"]')
    fireEvent.change(command, { target: { value: '["ls"]' } })
    const sandbox = screen.getByLabelText('沙箱模式')
    fireEvent.change(sandbox, { target: { value: 'local_readonly' } })
    expect(command).toHaveAttribute('placeholder', '["pwd"]')
    expect(command).toHaveAccessibleDescription('local_readonly 仅支持不带参数的 pwd 或 ls。')
    fireEvent.change(sandbox, { target: { value: 'docker' } })
    expect(command).toHaveValue('["ls"]')
    expect(command).toHaveAttribute('placeholder', '["node", "--version"]')
    expect(command).not.toHaveAccessibleDescription()
  })

  it.each([
    [400, '请检查输入'], [401, '请重新登录'], [403, '无权'], [404, '检查 Worker 配置'],
    [409, '幂等键与已有任务冲突'], [413, '请缩短'], [422, '请求被拒绝'], [503, '检查 Worker 配置'],
    [500, '保留相同输入和幂等键重试'], ['network', '保留相同输入和幂等键重试'],
  ] as const)('gives actionable enqueue feedback for %s', async (status, message) => {
    mockApi((_url, init) => {
      if (init.method !== 'POST') return
      if (status === 'network') throw new TypeError('Network unavailable')
      return new Response(null, { status })
    })
    render(<CloudExecutionJobsPanel {...props} />)
    await screen.findByRole('button', { name: job.id })
    fireEvent.change(screen.getByLabelText('命令参数（JSON argv）'), { target: { value: '["pwd"]' } })
    const key = screen.getByText(/^web-[0-9a-f]+$/).textContent
    fireEvent.click(screen.getByRole('button', { name: '派发任务' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(message)
    if (typeof status === 'number' && status < 500) expect(alert).not.toHaveTextContent('幂等键重试')
    expect(screen.getByText(/^web-[0-9a-f]+$/).textContent).toBe(key)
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

  it('notifies all named events, refreshes only for job updates, and reconnects manually after error', async () => {
    const streams = mockStreams()
    const fetcher = mockApi(url => url.searchParams.get('projectId') === 'project b' ? Response.json({ jobs: [] }) : undefined)
    const callback = vi.fn()
    const view = render(<CloudExecutionJobsPanel {...props} onLiveEvent={callback} />)
    await screen.findByRole('button', { name: job.id })
    const first = streams[0]!
    expect(first.url).toBe('/api/events/stream?projectId=p')
    expect(first.options.withCredentials).toBe(true)
    act(() => first.onopen?.())
    expect(screen.getByText('实时连接')).toBeVisible()
    const types = ['security_audit.recorded', 'work_request.created', 'execution_job.updated']
    for (const type of types) {
      await act(async () => { first.dispatchEvent(new Event(type)) })
      expect(callback).toHaveBeenLastCalledWith(type)
      expect(fetcher).toHaveBeenCalledTimes(type === 'execution_job.updated' ? 2 : 1)
    }
    view.rerender(<CloudExecutionJobsPanel {...props} projectId="project b" onLiveEvent={callback} />)
    expect(await screen.findByText('当前筛选条件下暂无任务。')).toBeVisible()
    expect(first.close).toHaveBeenCalledOnce()
    expect(streams[1]?.url).toBe('/api/events/stream?projectId=project+b')
    act(() => first.dispatchEvent(new Event(types[0]!)))
    expect(callback).toHaveBeenCalledTimes(3)
    act(() => streams[1]?.onerror?.())
    expect(screen.getByText('手动刷新')).toBeVisible()
    expect(streams[1]?.close).toHaveBeenCalledOnce()
    fetcher.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '刷新队列' }))
    await waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    expect(streams).toHaveLength(3)
    expect(streams[2]?.url).toBe(streams[1]?.url)
    act(() => streams[2]?.onopen?.())
    expect(screen.getByText('实时连接')).toBeVisible()
    await act(async () => { streams[2]?.dispatchEvent(new Event('execution_job.updated')) })
    expect(callback).toHaveBeenCalledTimes(4)
    expect(fetcher).toHaveBeenCalledTimes(2)
    view.unmount()
    expect(streams[1]?.close).toHaveBeenCalledOnce()
    expect(streams[2]?.close).toHaveBeenCalledOnce()
  })

  it('finishes slow queue and timeline reads, coalesces bursts, and drops pending refreshes on scope changes', async () => {
    type Read = { signal: AbortSignal; finish: (response: Response) => void }
    const lists: Read[] = []
    const timelines: Read[] = []
    const streams = mockStreams()
    mockApi((url, init) => new Promise<Response>(finish => {
      const reads = url.pathname.endsWith('/events') ? timelines : lists
      reads.push({ signal: init.signal!, finish })
    }))
    const view = render(<CloudExecutionJobsPanel {...props} />)
    const burst = () => {
      for (let i = 0; i < 4; i++) {
        act(() => { streams[0]!.dispatchEvent(new Event('execution_job.updated')) })
      }
    }
    burst()
    expect(lists).toHaveLength(1)
    expect(lists[0]!.signal.aborted).toBe(false)
    await act(async () => lists[0]!.finish(Response.json({ jobs: [job] })))
    expect(lists).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: job.id }))
    burst()
    expect(lists).toHaveLength(2)
    expect(timelines).toHaveLength(1)
    expect(lists[1]!.signal.aborted).toBe(false)
    expect(timelines[0]!.signal.aborted).toBe(false)
    await act(async () => {
      lists[1]!.finish(Response.json({ jobs: [job] }))
      timelines[0]!.finish(Response.json({ events: [event] }))
    })
    expect(screen.getByText('fenced_rejection')).toBeVisible()
    expect(lists).toHaveLength(3)
    expect(timelines).toHaveLength(2)

    burst()
    fireEvent.change(screen.getByLabelText('任务状态'), { target: { value: 'queued' } })
    expect(lists[2]!.signal.aborted).toBe(true)
    expect(timelines[1]!.signal.aborted).toBe(true)
    await act(async () => {
      lists[2]!.finish(Response.json({ jobs: [job] }))
      timelines[1]!.finish(Response.json({ events: [event] }))
    })
    expect(lists).toHaveLength(4)
    expect(timelines).toHaveLength(2)
    expect(screen.queryByRole('button', { name: job.id })).toBeNull()
    view.unmount()
    expect(lists[3]!.signal.aborted).toBe(true)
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

it('sends only a plan digest and distinguishes checked revisions from ordinary completions', async () => {
  const digest = 'b'.repeat(64)
  const bodies: unknown[] = []
  const proof = { status: 'passed', artifactDigest: 'd'.repeat(64), deliveryDigest: digest, leaseEpoch: job.leaseEpoch,
    cases: [{ id: 'AC.1', criterionId: 'AC', passed: true, kind: 'change' }] }
  const checked = { ...job, executorKind: 'native', status: 'completed', payload: { deliveryDigest: digest },
    resultSummary: { verification: proof, finalMessage: 'PRIVATE' } }
  mockApi((url, init) => {
    if (init.method === 'POST') { bodies.push(JSON.parse(String(init.body))); return Response.json({job:checked,created:true}) }
    if (url.pathname.endsWith('/jobs')) return Response.json({ jobs: [checked, { ...checked, id: 'plain', payload: {} }] })
    return Response.json({ events: [] })
  })
  render(<CloudExecutionJobsPanel {...props} />)
  fireEvent.click(await screen.findByRole('button', { name: job.id }))
  expect(screen.getByText(/独立验收通过/)).toBeVisible()
  expect(screen.getByText('AC.1')).toBeVisible()
  expect(screen.getByText(proof.artifactDigest)).toBeVisible()
  expect(screen.queryByText('PRIVATE')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name:'plain' }))
  expect(screen.getByText(/未执行独立验收/)).toBeVisible()
  fireEvent.change(screen.getByLabelText('执行器'), { target: { value: 'native' } })
  fireEvent.change(screen.getByLabelText(/任务说明/), { target: { value: 'rewrite labels' } })
  fireEvent.change(screen.getByLabelText(/验收计划摘要/), { target: { value: digest } })
  fireEvent.click(screen.getByRole('button', { name:'派发任务' }))
  await waitFor(() => expect(bodies).toHaveLength(1))
  expect(bodies[0]).toMatchObject({ payload: { prompt: 'rewrite labels', deliveryDigest:digest } })
})

it('presents reviewed checks, repairs and recall without rendering model prose and applies versioned owner corrections',async()=>{
  const digest = 'a'.repeat(64)
  const history:unknown[] = []
  const posts:unknown[] = []
  const checked = {...job,executorKind:'native',status:'completed',payload:{deliveryDigest:digest},resultSummary:{
    executionPlan:{source:'agent',steps:[{criterionId:'B',files:['app.py']}]},
    context:{collapsedSpans:3,restoredPages:1,bytesSaved:2902},usage:{promptTokens:2000,cacheHitTokens:500},
    recall:{status:'ready',lessons:[{jobId:'old',criterionId:'B'}],sources:[{id:'shipping',path:'docs/shipping.md',text:'PRIVATE'}],
      rejected:{stale:2,quarantined:1}},
    verification:{status:'passed',deliveryDigest:digest,artifactDigest:'b'.repeat(64),leaseEpoch:job.leaseEpoch,
      cases:[{id:'B.1',criterionId:'B',layer:'api',kind:'change',passed:true}],
      repairs:[{failed:[{id:'B.1',reason:'unexpected_result',dimension:'http_status',inspect:['app.py'],private:'PRIVATE'}]}],
      coverage:{total:1,executed:1,criteria:1,skipped:[],focused:['B.1'],lines:{total:12,executed:10,uncovered:{'app.py':[7,8]}}}}}}
  mockApi((url,init)=>{
    if (url.pathname.endsWith('/jobs')) return Response.json({jobs:[checked]})
    if (url.pathname.endsWith('/events')) return Response.json({events:history})
    if (url.pathname.endsWith('/lesson') && init.method==='POST') {
      const action = JSON.parse(String(init.body))
      posts.push(action)
      const revision = history.length+1, quarantined = action.action==='quarantine'
      history.push({...event,id:String(revision),eventType:quarantined?'lesson_quarantined':'lesson_restored',detail:{revision,reviewer:'owner'}})
      return Response.json({revision,quarantined,job:checked})
    }
  })
  const view=render(<CloudExecutionJobsPanel {...props} />)
  fireEvent.click(await screen.findByRole('button',{name:job.id}))
  expect(screen.getByText(/代码行.*10.*12/)).toBeVisible()
  expect(screen.getByText(/app.py.*7.*8/)).toBeVisible()
  expect(screen.getByText(/折叠 3.*恢复 1/)).toBeVisible()
  expect(screen.getByText(/第 1 轮.*B.1.*HTTP 状态码/)).toBeVisible()
  expect(screen.getByText('已排除 · 停用 1 · 规则或代码变化 2')).toBeVisible()
  expect(screen.getByText('变更 1 项 · 回归 0 项 · 修复 1 轮')).toBeVisible()
  expect(screen.getByText(/docs\/shipping.md/)).toBeVisible()
  expect(screen.queryByText(/PRIVATE/)).toBeNull()
  expect(screen.queryByRole('button',{name:'停用这条经验'})).toBeNull()
  view.rerender(<CloudExecutionJobsPanel {...props} canReview />)
  fireEvent.click(await screen.findByRole('button',{name:'停用这条经验'}))
  fireEvent.click(await screen.findByRole('button',{name:'恢复这条经验'}))
  expect(await screen.findByRole('button',{name:'停用这条经验'})).toBeVisible()
  expect(posts).toEqual([{action:'quarantine',expectedRevision:0},{action:'restore',expectedRevision:1}])
})

it('binds a project request only on demand and keeps its text out of the prompt until explicitly copied', async () => {
  const request = { id:'wr-1', organizationId:'org',projectId:'p', title:'Label browser',request:'Keep changes local.',
    status:'open',version:1,createdByUserId:'owner',claim:null,expiresAt:null,createdAt:new Date(job.updatedAt).toISOString(),updatedAt:new Date(job.updatedAt).toISOString() }
  const sent: Array<{ idempotencyKey:string }> = []
  const api = mockApi((url,init)=>{
    if (url.pathname==='/api/team/projects/p/work-requests') return Response.json({workRequests:[request]})
    if (init.method==='POST') {
      const body = JSON.parse(String(init.body))
      sent.push(body)
      return Response.json({job:{...job,...body,...(sent.length===3 && {workRequestId:null})},created:true})
    }
  })
  const {rerender}=render(<CloudExecutionJobsPanel {...props} />)
  await screen.findByRole('button',{name:job.id})
  fireEvent.change(screen.getByLabelText('执行器'),{target:{value:'native'}})
  expect(api).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button',{name:'关联团队请求'}))
  const select = await screen.findByRole('combobox',{name:'团队请求'})
  fireEvent.change(select,{target:{value:request.id}})
  const prompt=screen.getByRole('textbox',{name:/任务说明/})
  expect(prompt).toHaveValue('')
  fireEvent.click(screen.getByRole('button',{name:'填入请求正文'}))
  expect(prompt).toHaveValue(request.request)
  fireEvent.change(prompt,{target:{value:'Reviewed instructions'}})
  const send=screen.getByRole('button',{name:'派发任务'})
  fireEvent.click(send)
  await screen.findByText(/已创建任务/)
  expect(sent[0]).toMatchObject({workRequestId:request.id,payload:{prompt:'Reviewed instructions'}})
  expect(JSON.stringify(sent)).not.toContain(request.request)
  fireEvent.change(select,{target:{value:''}})
  fireEvent.click(send)
  await screen.findByText(/已创建任务/)
  expect(sent[1]).not.toHaveProperty('workRequestId')
  expect(sent[1]!.idempotencyKey).not.toBe(sent[0]!.idempotencyKey)
  fireEvent.change(select,{target:{value:request.id}})
  fireEvent.click(send)
  await screen.findByRole('alert')
  expect(screen.queryByText(/已创建任务/)).toBeNull()
  rerender(<CloudExecutionJobsPanel {...props} projectId="elsewhere" />)
  await screen.findByRole('alert')
  expect(screen.queryByRole('option',{name:/Label browser/})).toBeNull()
})

it('shows bounded operation metadata from this trace and lease without payloads or stale spans', async () => {
  const traceId = 'ingress-81'
  const op = {
    traceId,
    leaseEpoch: 2,
    spanId: '2.1',
    operation: 'model_request',
    startedAt: job.updatedAt,
    durationMs: 82,
    status: 'ok',
    body: 'private-prompt',
  }
  const resultSummary = {
    traceId,
    gatewayRoutes: [
      {
        traceId,
        leaseEpoch: 2,
        providerId: 'deepseek',
        model: 'deepseek-v4-pro',
        choice: 'fallback',
        probe: true,
        outcome: 'ok',
      },
      {
        traceId,
        leaseEpoch: 1,
        model: 'private-scope',
        providerId: 'deepseek',
        choice: 'primary',
        probe: false,
        outcome: 'ok',
      },
      {
        traceId,
        leaseEpoch: 2,
        model: 'sk-not-for-view',
        providerId: 'openai',
        choice: 'primary',
        probe: false,
        outcome: 'ok',
      },
    ],
    omittedOperations: 5,
    operations: [
      op,
      { ...op, spanId: '2.2', operation: 'verify_container', status: 'error' },
      { ...op, spanId: '2.3', operation: '__proto__' },
      { ...op, spanId: '2.4', operation: 'write_file', traceId: 'different' },
      { ...op, spanId: '1.4', leaseEpoch: 1, operation: 'run_command' },
      { ...op, spanId: '2.5', operation: 'read_file', durationMs: -1 },
      null,
    ],
  }
  mockApi((url) =>
    url.pathname.endsWith('/jobs')
      ? Response.json({ jobs: [{ ...job, status: 'failed', leaseOwner: null, traceId, resultSummary }] })
      : undefined,
  )
  render(<CloudExecutionJobsPanel {...props} />)
  fireEvent.click(await screen.findByRole('button', { name: job.id }))
  fireEvent.click(await screen.findByText(/执行追踪/))
  expect(screen.getByText(traceId)).toBeVisible()
  expect(screen.getByText('模型请求')).toBeVisible()
  expect(screen.getByText('deepseek-v4-pro').closest('li')).toHaveTextContent(/备用模型.*恢复探测/)
  expect(document.body.textContent).not.toMatch(/private-scope|sk-not-for-view/)
  expect(screen.getByText('容器验证').closest('li')).toHaveTextContent(/82 ms.*失败/)
  expect(screen.getByText(/已省略 5/)).toBeVisible()
  expect(document.body.textContent).not.toMatch(/private-prompt|写入文件|执行命令|读取文件|__proto__/)
})

it('explains why a potentially billed failed lease was held and identifies the last ledger call', async () => {
  const reviewCallId = 'beef'.repeat(16)
  mockApi((url) =>
    url.pathname.endsWith('/jobs')
      ? Response.json({
          jobs: [{ ...job, status: 'failed_timeout', leaseOwner: null, failureCode: 'MODEL_REVIEW_REQUIRED' }],
        })
      : Response.json({ events: [{ ...event, eventType: 'failed_timeout', leaseEpoch: 2, detail: { reviewCallId } }] }),
  )
  render(<CloudExecutionJobsPanel {...props} />)
  fireEvent.click(await screen.findByRole('button', { name: job.id }))
  expect(await screen.findByText(/请先核对模型账单/)).toBeVisible()
  expect(await screen.findByText(reviewCallId)).toBeVisible()
})
