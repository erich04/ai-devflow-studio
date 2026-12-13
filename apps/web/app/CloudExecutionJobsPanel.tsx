'use client'

import { Fragment, useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ExecutionTrace } from './ExecutionTrace'
import { DeliveryOutcome, LessonReview } from './DeliveryEvidence'
import { executionCompute, executionJobStatuses, type ExecutionJob, type ExecutionJobStatus, type ExecutionObject, type WorkRequest, type ProjectCompute } from '@ai-devflow/shared'
import { DevFlowApiError, enqueueExecutionJob, fetchExecutionJobEvents, fetchExecutionJobs, fetchProjectCompute, fetchWorkRequests } from './lib/devflow-api'
import { usePanelQuery } from './lib/use-panel-query'

const liveEvents = ['execution_job.updated', 'security_audit.recorded', 'work_request.created'] as const
type LiveEvent = typeof liveEvents[number]
type Scope = { orgId: string; projectId: string }
type Props = Scope & { canReview?:boolean; projectName?: string; onLiveEvent?: (type: LiveEvent) => void }
const pageSize = 20

// Use the same labels above the table and beside values in narrow panels.
const queueColumns: { label: string; render: (job: ExecutionJob, open: boolean, toggle: () => void) => ReactNode }[] = [
  { label: '任务 ID', render: (job, open, toggle) =>
    <button className="control-job" aria-expanded={open} onClick={toggle}>{job.id}</button> },
  { label: '执行器', render: job => job.executorKind },
  { label: '沙箱', render: job => job.sandboxMode },
  { label: '状态', render: job => <span className="control-badge" data-status={job.status}>{job.status}</span> },
  { label: 'Fencing Token', render: job => job.leaseEpoch },
  { label: '尝试 / 上限', render: job => job.attemptCount + ' / ' + job.maxAttempts },
  { label: '租约持有者', render: job => job.leaseOwner ?? '—' },
  { label: '输入摘要', render: job => <code title={job.inputDigest}>{job.inputDigest.slice(0, 12)}</code> },
  { label: '更新时间', render: job => <time dateTime={job.updatedAt}>{new Date(job.updatedAt).toLocaleString()}</time> },
]

function useQueueStream(projectId: string, receive: (type: LiveEvent) => void) {
  const [status, setStatus] = useState('手动刷新')
  const [attempt, setAttempt] = useState(0)
  const latest = useRef(receive)
  useEffect(() => { latest.current = receive }, [receive])
  useEffect(() => {
    if (typeof EventSource === 'undefined') return
    let source: EventSource
    try {
      source = new EventSource(`/api/events/stream?${new URLSearchParams({ projectId })}`, { withCredentials: true })
    } catch { return }
    let closed = false
    function close() {
      if (!closed) { closed = true; source.close() }
    }
    setStatus('连接中')
    source.onopen = () => { if (!closed) setStatus('实时连接') }
    source.onerror = () => {
      if (closed) return
      close()
      setStatus('手动刷新')
    }
    for (const type of liveEvents) {
      source.addEventListener(type, () => { if (!closed) latest.current(type) })
    }
    return close
  }, [projectId, attempt])
  function reconnect() {
    if (status === '手动刷新' && typeof EventSource !== 'undefined') setAttempt(n => n + 1)
  }
  return { status, reconnect }
}

const cpu = (v: number | null) => v === null ? '未采集' : (v / 1e6).toFixed(3) + ' s'
const memory = (v: number | null) => v === null ? '未采集' : (v / 1048576).toFixed(1) + ' MiB'

type MemberUsage = ProjectCompute['members'][number]
const usageColumns: { label: string; render: (member: MemberUsage) => ReactNode }[] = [
  { label: '成员', render: row => row.userId ?? '未归属' },
  { label: '尝试', render: row => row.attempts },
  { label: '耗时', render: row => row.elapsedMs === null ? '未采集' : (row.elapsedMs / 1000).toFixed(2) + ' s' },
  { label: 'CPU 时间', render: row => cpu(row.cpuUsec) },
  { label: '单容器峰值', render: row => memory(row.memoryPeakBytes) },
  { label: '预热命中', render: row => row.warmStarts },
  { label: '采样', render: row => row.incomplete ? row.incomplete + ' 次采样不完整' : '完整' },
]

function ResourceReport({ orgId, projectId, revision }: Scope & { revision: number }) {
  const load = useCallback((signal: AbortSignal) => fetchProjectCompute({ orgId, projectId, signal }), [orgId, projectId])
  const usage = usePanelQuery(load, revision)
  if (usage.state === 'loading') return <p>正在汇总用量…</p>
  if (usage.state === 'error') return <p role="alert">无法读取资源用量，请刷新队列后重试。</p>
  const { members, scope, limit, truncated } = usage.data
  return <div className="control-history">
    <h3>{scope === 'self' ? '我的资源用量' : '项目资源用量'}</h3>
    <p>{truncated && `仅显示最近 ${limit} 次。 `}按已结束的尝试统计，包含失败、重试和独立验收。缺失的读数未计入总量。</p>
    {members.length ? <div className="control-table-wrap queue-records">
      <table className="control-table" role="table" aria-label="执行资源用量">
        <thead role="rowgroup"><tr role="row">{usageColumns.map(({label}) =>
          <th role="columnheader" key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody role="rowgroup">{members.map(row => <tr className="queue-job" key={row.userId ?? ''} role="row">
          {usageColumns.map(({label,render}) => <td role="cell" key={label}>
            <span aria-hidden="true" className="queue-label">{label}</span>{render(row)}
          </td>)}
        </tr>)}</tbody>
      </table>
    </div> : <p>暂无已结束的尝试。</p>}
  </div>
}

function Measurement({ value }: { value: unknown }) {
  if (!value) return null
  try {
    const data = executionCompute(value)
    const mode = { warm:'预热', cold:'冷启动', local:'本地', unavailable:'未启动' }[data.startMode]
    return <span>{mode}{data.acquireMs !== null && ` ${data.acquireMs} ms`} · 耗时 {data.elapsedMs} ms · CPU {cpu(data.cpuUsec)}
      {' · 峰值 '}{memory(data.memoryPeakBytes)} · 已采样 {data.measured}/{data.containers} 个容器</span>
  } catch { return <span>资源读数无效</span> }
}

function Timeline({ job, revision, canReview, refresh }: { job:ExecutionJob; revision:number; canReview:boolean; refresh:()=>void }) {
  const {orgId,id:jobId} = job
  const load = useCallback((signal: AbortSignal) => fetchExecutionJobEvents({ orgId, jobId, signal }), [orgId, jobId])
  const events = usePanelQuery(load, revision)
  return <div className="control-history">
    {events.state==='ready' && <LessonReview job={job} events={events.data} canReview={canReview} refresh={refresh} />}
    {job.failureCode === 'MODEL_REVIEW_REQUIRED' && <p role="status">
      任务中断时已有模型调用可能计费，系统已停止自动重试。请先核对模型账单，再决定是否重新提交。
    </p>}
    {job.failureCode === 'MODEL_ID_MISMATCH' && <p role="status">服务商返回的模型与获准模型不符。费用待核对，已停止任务。</p>}
    {job.failureCode === 'MODEL_CIRCUIT_OPEN' && <p role="status">可用模型均处于熔断或恢复探测中。本次请求未发出。</p>}
    {job.failureCode === 'MODEL_RESPONSE_TIMEOUT' && <p role="status">模型响应超时，请核对费用后再重试。</p>}
    <ExecutionTrace job={job} />
    <h3>执行事件 · 仅追加</h3>
    {events.state === 'loading' ? <p>正在读取执行事件…</p> : events.state === 'error' ? <p role="alert">无法读取当前任务的事件。</p> :
      events.data.length ? <ol>{events.data.map(event => <li key={event.id}>
        <time dateTime={event.createdAt}>{new Date(event.createdAt).toLocaleString()}</time>
        <strong>{event.eventType}</strong><span>Epoch {event.leaseEpoch}</span>{event.workerId && <code>{event.workerId}</code>}
        <Measurement value={event.detail?.compute} />
        {event.leaseEpoch === job.leaseEpoch && job.failureCode === 'MODEL_REVIEW_REQUIRED' &&
          typeof event.detail?.reviewCallId === 'string' && /^[a-f0-9]{64}$/.test(event.detail.reviewCallId) &&
          <span>最近一次待核对的调用 <code style={{overflowWrap:'anywhere'}}>{event.detail.reviewCallId}</code></span>}
      </li>)}</ol> : <p>暂无执行事件。</p>}
  </div>
}

function newKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return 'web-' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

function enqueueErrorMessage(cause: unknown) {
  if (cause instanceof DevFlowApiError) {
    switch (cause.status) {
      case 400: return '任务参数无效，请检查输入和最大尝试次数。'
      case 401: return '请重新登录后再派发任务。'
      case 403: return '当前账号无权向此项目派发任务。'
      case 409: return '幂等键与已有任务冲突，请核对输入或重新生成键。'
      case 429: return cause.retryAfterSeconds ? `任务队列繁忙，请在 ${cause.retryAfterSeconds} 秒后用原幂等键重试。` : '任务队列繁忙，请稍后用原幂等键重试。'
      case 413: return '任务内容过大，请缩短命令参数或任务说明。'
      case 404:
      case 503: return '云端执行队列暂不可用，请检查 Worker 配置。'
    }
    if (cause.status >= 400 && cause.status < 500) return `派发请求被拒绝（${cause.status}）。请核对请求参数。`
  }
  return '未能确认派发结果。可保留相同输入和幂等键重试。'
}

function EnqueueForm({ orgId, projectId, onEnqueued }: Scope & { onEnqueued: () => void }) {
  const [kind, setKind] = useState<'command' | 'native'>('command')
  const [sandbox, setSandbox] = useState<'docker' | 'local_readonly'>('docker')
  const commandHintId = useId()
  const [command, setCommand] = useState('')
  const [task, setTask] = useState('')
  const [discovering, setDiscovering] = useState(false)
  const [requests, setRequests] = useState<WorkRequest[]>()
  const [requestId, setRequestId] = useState('')
  const selected = requests?.find(item => item.id === requestId)
  async function discoverRequests() {
    setDiscovering(true)
    setError('')
    try {
      const result = await fetchWorkRequests({ projectId, apiBaseUrl: '' })
      if (result.some(item => item.organizationId !== orgId)) throw new Error('Unexpected organization')
      setRequests(result)
    } catch { setError('无法读取本项目的团队请求，请重试。') }
    finally { setDiscovering(false) }
  }
  const [plan, setPlan] = useState('')
  const [attempts, setAttempts] = useState('')
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const attempted = useRef(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  useEffect(() => { setKey(newKey()) }, [])

  function regenerate() { setKey(newKey()); attempted.current = false; setNotice(''); setError('') }
  function edited() {
    if (attempted.current) regenerate()
    else { setError(''); setNotice('') }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !key) return
    setError(''); setNotice('')
    let payload: ExecutionObject
    if (kind === 'command') {
      try {
        const argv: unknown = JSON.parse(command)
        if (!Array.isArray(argv) || typeof argv[0] !== 'string' || !argv[0].trim() || !argv.every(arg => typeof arg === 'string')) throw new Error()
        payload = { argv }
      } catch { setError('命令须为非空的 JSON 字符串数组，第一项是可执行程序。'); return }
    } else {
      if (!task.trim()) { setError('请输入任务说明。'); return }
      const deliveryDigest = plan.trim()
      if (deliveryDigest && (sandbox !== 'docker' || !/^[a-f0-9]{64}$/.test(deliveryDigest))) {
        setError('独立验收需要 Docker 和 64 位小写十六进制计划摘要。')
        return
      }
      payload = { prompt: task.trim(), ...(deliveryDigest && { deliveryDigest }) }
    }
    if (attempts && (!/^\d+$/.test(attempts) || Number(attempts) < 1 || Number(attempts) > 2147483647)) {
      setError('最大尝试次数须为 1–2147483647 的整数。'); return
    }
    attempted.current = true
    setBusy(true)
    try {
      const result = await enqueueExecutionJob({ input: { orgId, projectId, idempotencyKey: key,
        ...(kind === 'native' && selected ? { workRequestId: selected.id } : {}),
        executorKind: kind, sandboxMode: sandbox, payload, ...(attempts ? { maxAttempts: Number(attempts) } : {}) } })
      setNotice(`${result.created ? '已创建任务' : '已复用现有任务（幂等去重）'} · ${result.job.id}`)
      onEnqueued()
    } catch (cause) {
      setError(enqueueErrorMessage(cause))
    } finally { setBusy(false) }
  }

  return <section className="studio-management-panel"><h2>派发云端沙箱任务</h2>
    <form method="post" onSubmit={submit} onChange={edited}>
      <fieldset className="control-fields" disabled={busy || discovering || !key}>
        <label>执行器<select value={kind} onChange={e => setKind(e.target.value as typeof kind)}>
          <option value="command">command</option><option value="native">native</option></select></label>
        <label>沙箱模式<select value={sandbox} onChange={e => setSandbox(e.target.value as typeof sandbox)}>
          <option value="docker">docker</option><option value="local_readonly">local_readonly</option></select></label>
        <label>最大尝试次数<input type="number" min="1" max="2147483647" step="1" value={attempts}
          placeholder="默认 3" onChange={e => setAttempts(e.target.value)} /></label>
        {kind === 'command' ? <div className="control-wide">
          <label>命令参数（JSON argv）<textarea required value={command}
            aria-describedby={sandbox === 'local_readonly' ? commandHintId : undefined}
            placeholder={sandbox === 'local_readonly' ? '["pwd"]' : '["node", "--version"]'} onChange={e => setCommand(e.target.value)} /></label>
          {sandbox === 'local_readonly' && <small id={commandHintId}>local_readonly 仅支持不带参数的 pwd 或 ls。</small>}
        </div> :
          <><div className="control-wide">
            {!requests ? <button type="button" onClick={discoverRequests}>{discovering ? '读取中…' : '关联团队请求'}</button> :
              requests.length === 0 ? <small>本项目还没有团队请求。</small> :
              <label>团队请求（可选）
                <select aria-label="团队请求" value={requestId} onChange={event => setRequestId(event.target.value)}>
                  <option value="">不关联</option>
                  {requests.map(item => <option key={item.id} value={item.id}>{item.title} · {item.id}</option>)}
                </select>
              </label>}
            {selected && <div className="delivery-detail">
              <p>仅关联来源，不会领取请求。请核对任务说明，派发后模型将收到其中的内容。</p>
              <details><summary>查看请求正文</summary><p>{selected.request}</p></details>
              <button type="button" disabled={Boolean(task.trim())} onClick={() => { edited(); setTask(selected.request) }}>填入请求正文</button>
              {task.trim() && <small>如需重新填入，请先清空任务说明。</small>}
            </div>}
          </div>
          <label className="control-wide">任务说明<textarea required value={task} placeholder="描述交给 native 执行器的任务"
            onChange={e => setTask(e.target.value)} /><small>需由支持 native 任务的 Worker 领取。</small></label>
          {(sandbox === 'docker' || plan) && <label className="control-wide">验收计划摘要（可选）
            <input value={plan} onChange={e => setPlan(e.target.value)} placeholder="Worker 生成的 SHA-256" />
            <small>填写后按预置的 Python 用例独立验证。留空时只运行任务，不保留交付文件。</small>
          </label>}</>}
        <div className="control-wide control-key"><span>幂等键</span><code>{key || '生成中…'}</code>
          <button type="button" onClick={regenerate}>重新生成键</button></div>
        <button className="control-primary" type="submit">{busy ? '派发中…' : '派发任务'}</button>
      </fieldset>
    </form>
    {notice && <p role="status" className="control-notice">{notice}</p>}
    {error && <p role="alert" className="control-notice">{error}</p>}
  </section>
}

function Queue({ orgId, projectId, projectName, onLiveEvent, canReview=false }: Props) {
  const [status, setStatus] = useState<ExecutionJobStatus | ''>('')
  const [offset, setOffset] = useState(0)
  const [usageOpen, setUsageOpen] = useState(false)
  const [expanded, setExpanded] = useState('')
  const [revision, setRevision] = useState(0)
  const refresh = () => setRevision(n => n + 1)
  const connection = useQueueStream(projectId, type => {
    if (type === 'execution_job.updated') refresh()
    onLiveEvent?.(type)
  })
  const load = useCallback((signal: AbortSignal) => fetchExecutionJobs({
    orgId, projectId, ...(status ? { status } : {}), offset, limit: pageSize + 1, signal,
  }), [orgId, projectId, status, offset])
  const jobs = usePanelQuery(load, revision)
  const unavailable = jobs.state === 'error' && jobs.error instanceof DevFlowApiError && [404, 503].includes(jobs.error.status)

  return <div className="control-stack">
    <section className="studio-management-panel"><div className="control-heading"><h2>云端执行队列 · {projectName ?? projectId}</h2>
      <span className="control-badge" data-status={connection.status === '实时连接' ? 'allowed' : 'idle'}>{connection.status}</span></div>
      <div className="control-filters"><label>任务状态<select value={status} onChange={e => {
        setStatus(e.target.value as typeof status); setOffset(0); setExpanded('')
      }}><option value="">全部状态</option>{executionJobStatuses.map(value => <option key={value}>{value}</option>)}</select></label>
        <button onClick={() => { refresh(); connection.reconnect() }}>刷新队列</button>
        <button aria-expanded={usageOpen} onClick={() => setUsageOpen(v => !v)}>{usageOpen ? '收起资源用量' : '查看资源用量'}</button></div>
      {usageOpen && <ResourceReport orgId={orgId} projectId={projectId} revision={revision} />}
      {jobs.state === 'loading' ? <p>正在查询任务…</p> : jobs.state === 'error' ?
        <p className="control-notice" role="alert">{unavailable ? '队列列表暂不可用。请检查部署是否已启用云端 Worker 和任务列表接口。' :
          jobs.error instanceof DevFlowApiError && jobs.error.status === 403 ? '当前账号没有读取项目队列的权限。' : '读取队列失败，请刷新重试。'}</p> :
        jobs.data.length ? <div className="control-table-wrap queue-records" tabIndex={0} role="region" aria-label="云端任务记录">
          <table className="control-table" role="table" aria-label="云端任务记录">
            <thead role="rowgroup"><tr role="row">{queueColumns.map(({ label }) =>
              <th role="columnheader" scope="col" key={label}>{label}</th>)}</tr></thead>
            <tbody role="rowgroup">{jobs.data.slice(0, pageSize).map(job => <Fragment key={job.id}>
              <tr role="row" className="queue-job">
                {queueColumns.map(({ label, render }) => <td key={label} role="cell">
                  <span aria-hidden="true" className="queue-label">{label}</span>
                  {render(job, expanded === job.id, () => setExpanded(expanded === job.id ? '' : job.id))}
                </td>)}
              </tr>
              {expanded === job.id && <tr role="row"><td role="cell" colSpan={queueColumns.length}>
                {job.workRequestId && <p className="delivery-detail">关联需求 <code>{job.workRequestId}</code></p>}
                <DeliveryOutcome job={job} />
                <Timeline job={job} revision={revision} canReview={canReview} refresh={refresh} />
              </td></tr>}
            </Fragment>)}</tbody>
          </table>
        </div> : <p>当前筛选条件下暂无任务。</p>}
      <div className="control-pages"><span>第 {offset / pageSize + 1} 页</span>
        <button disabled={!offset} onClick={() => { setExpanded(''); setOffset(offset - pageSize) }}>上一页</button>
        <button disabled={jobs.state !== 'ready' || jobs.data.length <= pageSize} onClick={() => { setExpanded(''); setOffset(offset + pageSize) }}>下一页</button></div>
    </section>
    <EnqueueForm orgId={orgId} projectId={projectId} onEnqueued={refresh} />
  </div>
}

export function CloudExecutionJobsPanel(props: Props) {
  return <Queue key={JSON.stringify([props.orgId, props.projectId])} {...props} />
}
