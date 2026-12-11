'use client'

import { useCallback, useState, type FormEvent } from 'react'
import { parseOrgQuotaUpdate, securityEventTypes, securityResults, type OrgQuota, type SecurityAuditFilter } from '@ai-devflow/shared'
import { DevFlowApiError, fetchOrganizationQuota, fetchProjectMemoryBank, fetchSecurityAuditEvents,
  microUsdToUsd, updateOrganizationQuota, usdToMicroUsd } from './lib/devflow-api'
import { usePanelQuery } from './lib/use-panel-query'

type ProjectChoice = { id: string; name: string }
type Props = { orgId: string; isOwner: boolean; archived?: boolean; projects: ProjectChoice[] }
const pageSize = 20
const forbidden = (error: unknown) => error instanceof DevFlowApiError && error.status === 403

function QuotaDetails({ initial, editable, onSaved }: { initial: OrgQuota; editable: boolean; onSaved: () => void }) {
  const [quota, setQuota] = useState(initial)
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving || !editable) return
    const data = new FormData(event.currentTarget)
    setError(''); setMessage('')
    let changes
    try {
      const runs = String(data.get('runs'))
      const threshold = String(data.get('threshold'))
      if (!/^\d+$/.test(runs) || !/^\d+$/.test(threshold)) throw new Error()
      changes = parseOrgQuotaUpdate({ monthlyBudgetMicroUsd: usdToMicroUsd(String(data.get('usd'))),
        maxConcurrentRuns: Number(runs), warnThresholdPct: Number(threshold) })
    } catch {
      setError('请检查配额。预算最多可有六位小数且须在安全整数范围内，并发数须为 0–2147483647，预警比例须为 1–100 的整数。')
      return
    }
    setSaving(true)
    try {
      const saved = await updateOrganizationQuota({ orgId: quota.orgId, quota: changes })
      setQuota(saved); setEditing(false); setMessage('配额已保存。'); onSaved()
    } catch (cause) {
      if (forbidden(cause)) setError('保存请求被拒绝（403）。请核对组织状态、管理员权限和访问地址，再重试或重新加载页面。')
      else setError('未能确认保存结果，请重新加载后核对配额。')
    } finally { setSaving(false) }
  }

  return <>
    <dl className="control-metrics">
      <div><dt>每月预算上限 · USD</dt><dd>${microUsdToUsd(quota.monthlyBudgetMicroUsd)}</dd></div>
      <div><dt>最大并发运行数</dt><dd>{quota.maxConcurrentRuns}</dd></div>
      <div><dt>预算预警阈值</dt><dd>{quota.warnThresholdPct}%</dd></div>
    </dl>
    <p>最近更新 · <time dateTime={quota.updatedAt}>{new Date(quota.updatedAt).toLocaleString()}</time> · {quota.updatedBy ?? '系统默认'}</p>
    {error && <p role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
    {editing && editable ? <form method="post" onSubmit={save}>
      <fieldset className="control-fields" disabled={saving}>
        <legend>编辑组织配额</legend>
        <label>月度预算（USD）<input name="usd" inputMode="decimal" required defaultValue={microUsdToUsd(quota.monthlyBudgetMicroUsd)} /></label>
        <label>最大并发数<input name="runs" type="number" min="0" max="2147483647" required defaultValue={quota.maxConcurrentRuns} /></label>
        <label>预警比例（%）<input name="threshold" type="number" min="1" max="100" required defaultValue={quota.warnThresholdPct} /></label>
        <div className="control-actions"><button className="control-primary">{saving ? '保存中…' : '保存配额'}</button>
          <button type="button" onClick={() => { setEditing(false); setError('') }}>取消</button></div>
      </fieldset>
    </form> : editable && <button onClick={() => { setEditing(true); setMessage(''); setError('') }}>编辑配额</button>}
  </>
}

function QuotaCard({ orgId, archived, onSaved }: { orgId: string; archived: boolean; onSaved: () => void }) {
  const load = useCallback((signal: AbortSignal) => fetchOrganizationQuota({ orgId, signal }), [orgId])
  const quota = usePanelQuery(load)
  if (quota.state === 'loading') return <p>正在读取组织配额…</p>
  if (quota.state === 'error') return <p role="alert">{forbidden(quota.error) ? '当前账号没有读取配额的权限。' : '无法读取配额，请重新加载。'}</p>
  return <QuotaDetails initial={quota.data} editable={!archived} onSaved={onSaved} />
}

function AuditStream({ orgId, projects, revision, onRefresh }: { orgId: string; projects: ProjectChoice[]; revision: number; onRefresh: () => void }) {
  const [filter, setFilter] = useState<Pick<SecurityAuditFilter, 'eventType' | 'result' | 'projectId'>>({})
  const [offset, setOffset] = useState(0)
  const load = useCallback((signal: AbortSignal) =>
    fetchSecurityAuditEvents({ orgId, ...filter, limit: pageSize + 1, offset, signal }), [orgId, filter, offset])
  const audit = usePanelQuery(load, revision)
  function change(key: keyof typeof filter, value: string) {
    setOffset(0)
    setFilter(previous => {
      const next = { ...previous }
      if (!value) delete next[key]
      else return { ...next, [key]: value }
      return next
    })
  }
  // Reconcile before effects run so even the first read after archiving uses page one of the valid scope.
  if (filter.projectId && !projects.some(project => project.id === filter.projectId)) {
    change('projectId', '')
  }
  return <>
    <div className="control-filters">
      <label>事件类型<select value={filter.eventType ?? 'all'} onChange={e => change('eventType', e.target.value === 'all' ? '' : e.target.value)}>
        <option value="all">全部类型</option>{securityEventTypes.map(type => <option key={type}>{type}</option>)}</select></label>
      <label>审计结果<select value={filter.result ?? 'all'} onChange={e => change('result', e.target.value === 'all' ? '' : e.target.value)}>
        <option value="all">全部结果</option>{securityResults.map(result => <option key={result}>{result}</option>)}</select></label>
      {projects.length > 0 && <label>审计项目<select value={filter.projectId ?? ''} onChange={e => change('projectId', e.target.value)}>
        <option value="">全部项目</option>{projects.map(project => <option value={project.id} key={project.id}>{project.name}</option>)}</select></label>}
      <button onClick={onRefresh}>刷新审计记录</button>
    </div>
    {audit.state === 'loading' ? <p>正在读取审计记录…</p> : audit.state === 'error' ?
      <p role="alert">{forbidden(audit.error) ? '当前账号没有读取安全审计的权限。' : '读取审计记录失败，请稍后重试。'}</p> :
      audit.data.length ? <div className="control-table-wrap" tabIndex={0} role="region" aria-label="安全审计记录"><table className="control-table" aria-label="安全审计记录">
        <thead><tr>{['记录时间', '事件类型', '结果', '操作人', '项目', 'Trace ID', '原因'].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{audit.data.slice(0, pageSize).map(event => <tr key={event.id}>
          <td><time dateTime={event.createdAt}>{new Date(event.createdAt).toLocaleString()}</time></td>
          <td><code>{event.eventType}</code></td><td><span className="control-badge" data-status={event.result}>{event.result}</span></td>
          <td>{event.actorId ?? event.actorKind}</td><td>{event.projectId ?? '—'}</td><td><code>{event.traceId ?? '—'}</code></td><td>{event.reason}</td>
        </tr>)}</tbody></table></div> : <p>没有符合条件的审计记录。</p>}
    <div className="control-pages"><span>第 {offset / pageSize + 1} 页</span>
      <button disabled={!offset} onClick={() => setOffset(offset - pageSize)}>上一页</button>
      <button disabled={audit.state !== 'ready' || audit.data.length <= pageSize} onClick={() => setOffset(offset + pageSize)}>下一页</button></div>
  </>
}

function BankIdentifiers({ orgId, projectId }: { orgId: string; projectId: string }) {
  const load = useCallback((signal: AbortSignal) => Promise.all((['project', 'user'] as const).map(scope =>
    fetchProjectMemoryBank({ orgId, projectId, scope, signal }))), [orgId, projectId])
  const banks = usePanelQuery(load)
  if (banks.state === 'loading') return <p>正在解析隔离标识…</p>
  if (banks.state === 'error') return <p role="alert">无法解析标识，请检查项目权限后重试。</p>
  return <dl className="control-identifiers">{banks.data.map(bank => <div key={bank.scope}>
    <dt>{bank.scope === 'project' ? '项目级 · project' : '当前用户 · user'}</dt><dd><code>{bank.bankId}</code></dd>
  </div>)}</dl>
}

function Governance({ orgId, isOwner, archived = false, projects }: Props) {
  const [projectId, setProjectId] = useState('')
  const [revision, setRevision] = useState(0)
  const refreshAudit = () => setRevision(n => n + 1)
  return <div className="control-stack">
    <section aria-label="组织配额"><div className="control-heading"><h2>月度预算与并发配额</h2>
      <span className="control-badge">{isOwner && !archived ? '组织级' : '只读'}</span></div>
      {isOwner ? <QuotaCard orgId={orgId} archived={archived} onSaved={refreshAudit} /> : <p>仅组织管理员可查看和编辑配额。</p>}
    </section>
    <section aria-label="不可删安全审计流"><div className="control-heading"><h2>安全审计流</h2>
      <span className="control-badge">Postgres 仅追加 · 不可修改或删除</span></div>
      {isOwner ? <AuditStream orgId={orgId} projects={projects} revision={revision} onRefresh={refreshAudit} /> : <p>安全审计记录仅对组织管理员开放。</p>}
    </section>
    <section aria-label="Hindsight Bank 隔离标识"><h2>Hindsight Bank 隔离标识</h2>
      <p>服务端根据当前组织、项目和登录用户确定标识。客户端提交的 <code>bank_id</code> 覆盖值会被拒绝。</p>
      {projects.length ? <label className="control-project">选择记忆库项目<select value={projectId} onChange={e => setProjectId(e.target.value)}>
        <option value="">请选择项目</option>{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label> : <p>当前组织没有可访问的项目。</p>}
      {projects.some(p => p.id === projectId) && <BankIdentifiers orgId={orgId} projectId={projectId} />}
    </section>
  </div>
}

export function OrgQuotaAuditPanel(props: Props) {
  return <Governance key={props.orgId} {...props} />
}
