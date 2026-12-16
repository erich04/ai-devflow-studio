import { useCallback, useEffect, useRef, useState } from 'react'
import {
  STANDING_AGREEMENT_BYTES, type StandingAgreement,
  PROJECT_KNOWLEDGE_PAGES,
  type AgentProviderConfig, type ProjectKnowledgePageId, type ProjectKnowledgePages, type ProjectMemoryDocumentStatus, type ProjectMemoryKind,
  type ProjectMemoryItem, type ProjectMemoryPage, type ProjectMemorySourceKind, type ProjectMemoryStatus, type ProjectMemoryRetrievalSettings,
} from '@ai-devflow/shared'
import { getDesktopApi, type DevFlowDesktopApi } from '../desktop-api'
import { MemoryConsolidation } from './MemoryConsolidation'
import { ConversationBody } from '../ConversationBody'

type Api = Pick<DevFlowDesktopApi, 'getProjectMemoryStatus' | 'configureProjectMemory' | 'listProjectMemories' | 'updateProjectMemory' |
  'forgetProjectMemory' | 'forgetProjectMemorySource' | 'clearProjectMemory'> &
  Partial<Pick<DevFlowDesktopApi, 'reviewProjectMemory' | 'memoryConsolidation' | 'inspectProjectMemoryRetrieval' | 'setStandingAgreement' | 'listAgentProviders' | 'listProjectKnowledgePages' | 'refreshProjectKnowledgePage'>>

const KINDS: Array<{ kind: ProjectMemoryKind; label: string; empty: string }> = [
  { kind: 'observation', label: '观察', empty: '还没有归纳出观察。写入几次讨论或编码记录后会出现。' },
  { kind: 'world', label: '事实', empty: '还没有抽取到项目事实。' },
  { kind: 'experience', label: '经历', empty: '还没有记录 Agent 的经历。' },
]
const RELAY_LABEL = new Map<string,string>([
  ['timeout','模型请求超时'],['budget','团队预算不可用'],['transport','网络连接失败'],['rate_limit','模型限流'],
  ['upstream','模型服务异常'],['format','响应格式或用量异常'],['internal','中继异常'],
])
function relayDescription(marker:string) {
  const [,reason,id]=marker.slice(1,-1).split(':')
  return (RELAY_LABEL.get(reason??'')??'中继异常')+' · 关联号 model-call-'+id
}
const SOURCE_LABEL: Record<ProjectMemorySourceKind, string> = { conversation: '讨论', coding_run: '编码记录', artifact: '流程文档', legacy: '旧版记忆', commit: '提交记录', retrospective: '验收复盘' }
const STATUS_LABEL: Record<ProjectMemoryDocumentStatus, string> = {
  queued: '等待写入', submitted: '写入中', retained: '已写入', excluded: '仅本地保留', failed: '写入失败', delete_pending: '正在忘记', deleted: '已忘记',
}
const DEFAULT_ENDPOINT = 'http://127.0.0.1:8890'
/** The essentials page, the one coding briefs include. */
const FIRST_KNOWLEDGE_PAGE = PROJECT_KNOWLEDGE_PAGES[0]!.id
const time = (iso: string) => new Date(iso).toLocaleString('zh-CN', { hour12: false })
const message = (reason: unknown, fallback: string) => reason instanceof Error && reason.message ? reason.message.replace(/^Error invoking remote method '[^']+': (Error: )?/u, '') : fallback

function RetrievalInspector({ projectId, inspect, busy }: {
  projectId: string
  inspect: NonNullable<Api['inspectProjectMemoryRetrieval']>
  busy: boolean
}) {
  const [reading, setReading] = useState(false)
  const [settings, setSettings] = useState<ProjectMemoryRetrievalSettings | 'unavailable'>()
  async function read() {
    setSettings(undefined)
    setReading(true)
    try { setSettings(await inspect({ projectId })) }
    catch { setSettings('unavailable') }
    finally { setReading(false) }
  }
  return <div>
    <button type="button" className="ghost-button" disabled={busy || reading} onClick={() => void read()}>
      {reading ? '正在读取…' : '查看检索设置'}
    </button>
    {settings && <p role="status" className="project-memory-meta">{settings === 'unavailable'
      ? '暂时无法读取检索设置，请检查记忆服务和当前项目归属。'
      : `查询时的设置 · 图检索${settings.graph ? '开启' : '关闭'} · 服务端重排${settings.reranking ? '开启' : '关闭'} · 本机重排${{
        lexical: '使用关键词', apple: '使用 Apple 语义相似度', off: '关闭',
      }[settings.local]}`}</p>}
  </div>
}

function StandingEditor({ agreement, busy, save }: { agreement: StandingAgreement; busy: boolean; save: (text: string) => void }) {
  const [draft, setDraft] = useState(agreement.text)
  const bytes = new TextEncoder().encode(draft).byteLength
  const text = draft.trim()
  return <section className="stack" aria-label="常驻约定">
    <strong>讨论常驻约定</strong>
    <p className="project-memory-meta" id="standing-help">仅保存你本人确认的表达方式和工作习惯。下次讨论随请求发送给模型，本轮要求优先。不会授权操作或批准 Gate。清空项目记忆时一并移除。</p>
    <textarea className="input" rows={3} aria-label="讨论常驻约定" aria-describedby="standing-help" disabled={busy}
      value={draft} placeholder="例如，先写验收结果，再列风险，最后解释原因。" onChange={event => setDraft(event.target.value)} />
    <div className="project-memory-actions">
      <button type="button" className="ghost-button" disabled={busy || text === agreement.text || bytes > STANDING_AGREEMENT_BYTES}
        onClick={() => save(text)}>{!text && agreement.text ? '确认移除约定' : '确认并保存约定'}</button>
      <span className={bytes > STANDING_AGREEMENT_BYTES ? 'error-note' : 'project-memory-meta'}>{bytes} / {STANDING_AGREEMENT_BYTES} 字节</span>
    </div>
  </section>
}

/** ADR 0030: one place to switch project memory on or off and to see, edit, delete or clear what it learned. */
function reviewStatus(item: ProjectMemoryItem) {
  const r = item.review
  if (!r) return item.kind === 'observation' ? '召回时核对每一条来源事实' : '召回时核对来源'
  const label =
    r.reason === 'superseded'
      ? '已被更新的决定替代'
      : r.reason === 'pending'
        ? '本地已隔离，远端变更待核对'
        : r.reason === 'failed_check'
          ? '独立验收未通过，暂时隔离'
          : r.changed
            ? '内容已变化，待重新核对'
            : r.expired
              ? '确认已过期，暂时隔离'
              : { quarantined: '已隔离', deleted: '已移除', confirmed: '已确认', corrected: '已更正' }[r.state]
  return [label, '版本 ' + r.version, r.expiresAt && !r.expired && !r.changed ? '有效至 ' + time(r.expiresAt) : '']
    .filter(Boolean)
    .join(' · ')
}

export function ProjectMemoryPanel(props:{ projectId:string; api?:Api }) {
  return <ProjectMemorySettings key={props.projectId} {...props}/>
}
function ProjectMemorySettings({ projectId, api: injected }: { projectId: string; api?: Api }) {
  const api = injected ?? getDesktopApi()
  const [status, setStatus] = useState<ProjectMemoryStatus>()
  const [providers, setProviders] = useState<AgentProviderConfig[]>([])
  const [endpoint, setEndpoint] = useState(DEFAULT_ENDPOINT)
  const [providerId, setProviderId] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [kind, setKind] = useState<ProjectMemoryKind>('observation')
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  const [offset, setOffset] = useState(0)
  const [page, setPage] = useState<ProjectMemoryPage>()
  const [editing, setEditing] = useState<{ id: string; text: string; expectedRevision: string }>()
  const [confirmClear, setConfirmClear] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [listError, setListError] = useState('')
  const [pages, setPages] = useState<ProjectKnowledgePages>()
  const [pageId, setPageId] = useState<ProjectKnowledgePageId>(FIRST_KNOWLEDGE_PAGE)
  const [pagesError, setPagesError] = useState('')
  const [pageNotice, setPageNotice] = useState('')

  useEffect(() => {
    let cancelled = false
    setStatus(undefined); setPage(undefined); setError(''); setListError(''); setApiKey(''); setEditing(undefined); setConfirmClear(false)
    setKind('observation'); setSearch(''); setQuery(''); setOffset(0)
    setPages(undefined); setPagesError(''); setPageNotice(''); setPageId(FIRST_KNOWLEDGE_PAGE)
    void api?.getProjectMemoryStatus?.({ projectId }).then((value) => {
      if (cancelled) return
      setStatus(value); setEndpoint(value.endpoint || DEFAULT_ENDPOINT)
      if (value.providerId) setProviderId(value.providerId)
    }).catch((reason: unknown) => { if (!cancelled) setError(message(reason, '无法读取项目记忆状态。')) })
    void api?.listAgentProviders?.().then((value) => {
      if (cancelled) return
      const saved = value.filter((provider) => provider.kind !== 'fake' && provider.maskedCredential)
      setProviders(saved)
      setProviderId((current) => current || saved[0]?.id || '')
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [api, projectId])

  const configured = Boolean(status?.configured)
  const requestedPage = useRef(0)
  const requestedKnowledge = useRef(0)
  const loadPage = useCallback(async () => {
    const request = ++requestedPage.current
    if (!api?.listProjectMemories || !configured) return
    try {
      setListError('')
      const next = await api.listProjectMemories({ projectId, kind, ...(query ? { query } : {}), ...(offset ? { offset } : {}) })
      if (requestedPage.current === request) setPage(next)
    } catch (reason) {
      if (requestedPage.current !== request) return
      setPage(undefined)
      setListError(message(reason, '无法读取记忆列表。'))
    }
  }, [api, configured, projectId, kind, query, offset])
  useEffect(() => {
    setPage(undefined)
    void loadPage()
    return () => { requestedPage.current++ }
  }, [loadPage])
  const loadPages = useCallback(async () => {
    const request = ++requestedKnowledge.current
    if (!api?.listProjectKnowledgePages || !configured) return
    try {
      setPagesError('')
      const next = await api.listProjectKnowledgePages({ projectId })
      if (requestedKnowledge.current === request) setPages(next)
    } catch (reason) {
      if (requestedKnowledge.current !== request) return
      setPages(undefined)
      setPagesError(message(reason, '无法读取知识页。'))
    }
  }, [api, configured, projectId])
  useEffect(() => {
    void loadPages()
    return () => { requestedKnowledge.current++ }
  }, [loadPages])

  if (!api?.getProjectMemoryStatus || !api.configureProjectMemory) return null

  async function act(operation: () => Promise<ProjectMemoryStatus | undefined>, reload = true) {
    setBusy(true); setError('')
    try {
      const next = await operation()
      if (next) { setStatus(next); if (next.providerId) setProviderId(next.providerId) }
      setApiKey(''); setEditing(undefined); setConfirmClear(false)
      if (reload) { await loadPage(); await loadPages() }
    } catch (reason) { setError(message(reason, '项目记忆操作未完成。')); if (reload) await loadPage() }
    finally { setBusy(false) }
  }
  const configure = (enabled: boolean) => act(() => api.configureProjectMemory!({ projectId, enabled, endpoint, providerId,
    ...(apiKey ? { apiKey } : {}) }))
  const counts = status?.counts ?? {}
  const kindInfo = KINDS.find((item) => item.kind === kind)!
  const pageEnd = page ? Math.min(page.total, page.offset + page.limit) : 0
  const knowledge = pages?.pages.find((item) => item.id === pageId)
  async function refreshKnowledgePage(id: ProjectKnowledgePageId) {
    setBusy(true); setPagesError(''); setPageNotice('')
    try {
      requestedKnowledge.current++
      setPages(await api!.refreshProjectKnowledgePage!({ projectId, pageId: id }))
      setPageNotice('已开始整理，通常需要几十秒；完成后点「重新读取」查看。')
    } catch (reason) { setPagesError(message(reason, '知识页没有开始整理。')) }
    finally { setBusy(false) }
  }

  return <section className="card stack project-memory-panel" aria-label="项目记忆">
    <div className="row">
      <strong>项目记忆</strong>
      <span className={`pill ${status?.enabled ? 'good' : 'soft'}`}>{status?.enabled ? '已开启' : configured ? '已关闭' : '未开启'}</span>
    </div>
    <p>开启后，Hindsight 从你的讨论发言、已批准的流程文档、提交记录和宿主测试统计中提取信息。助手的回复不会作为讨论证据写入。召回时会核对来源，你可以在下方确认、更正或隔离记忆。</p>
    {status?.unavailableReason && <p className="error-note" role="status">{status.unavailableReason}</p>}

    {status && !status.enabled && <details open={!configured}>
      <summary>{configured ? '重新开启' : '开启设置'}</summary>
      <div className="stack">
        <label className="field"><span>Hindsight 服务地址</span>
          <input className="input" aria-label="Hindsight 服务地址" value={endpoint} disabled={busy} onChange={(event) => setEndpoint(event.target.value)} /></label>
        <label className="field"><span>抽取用的模型 Provider</span>
          <select className="select" aria-label="抽取用的模型 Provider" value={providerId} disabled={busy} onChange={(event) => setProviderId(event.target.value)}>
            {providers.length === 0 && <option value="">请先在设置中保存 Provider</option>}
            {providers.map((provider) => <option key={provider.id} value={provider.id}>{provider.name} · {provider.model}</option>)}
          </select>
        </label>
        <label className="field"><span>Hindsight API Key（可选）</span>
          <input className="input" aria-label="项目记忆 Hindsight API Key" type="password" autoComplete="new-password" value={apiKey}
            disabled={busy} placeholder="本机服务留空即可" onChange={(event) => setApiKey(event.target.value)} /></label>
        <p className="empty-note">Hindsight 抽取和归纳时的模型调用经本机中继计入团队项目预算，实际费用取决于模型和内容长度。需要先把本地项目配对到团队项目。</p>
        <div className="project-memory-actions">
          <button type="button" className="primary-button" disabled={busy || !providerId || !endpoint.trim()} onClick={() => void configure(true)}>开启项目记忆</button>
          {!providerId && <span className="project-memory-meta">先在「设置／模型与执行方式」保存一个 Provider。</span>}
        </div>
      </div>
    </details>}
    {status?.projectId === projectId && status.enabled && api.inspectProjectMemoryRetrieval &&
      <RetrievalInspector key={JSON.stringify([projectId, status.bankId, status.endpoint])} projectId={projectId}
        inspect={api.inspectProjectMemoryRetrieval} busy={busy} />}
    {status?.enabled && <div className="project-memory-actions">
      <button type="button" className="ghost-button" disabled={busy} onClick={() => void configure(false)}>关闭项目记忆</button>
      <button type="button" className="ghost-button" disabled={busy} onClick={() => setConfirmClear(true)}>清空记忆…</button>
    </div>}
    {confirmClear && status?.bankId && <div className="agent-advisory" role="alertdialog" aria-label="确认清空项目记忆">
      <span>立即停止使用本库记忆并清除常驻约定，后台将删除远端旧库。已写入过的来源不会重新学习。此操作不能撤销。</span>
      <div className="project-memory-actions">
        <button type="button" className="ghost-button" disabled={busy}
          onClick={() => void act(() => api.clearProjectMemory!({ projectId, bankId: status.bankId!, confirm: 'clear' }))}>确认清空</button>
        <button type="button" className="ghost-button" disabled={busy} onClick={() => setConfirmClear(false)}>取消</button>
      </div>
    </div>}
    {configured && <p className="project-memory-meta">来源：已写入 {counts.retained ?? 0} · 等待 {(counts.queued ?? 0) + (counts.submitted ?? 0)} · 仅本地 {counts.excluded ?? 0} · 写入失败 {counts.failed ?? 0} · 已忘记 {(counts.deleted ?? 0) + (counts.delete_pending ?? 0)}</p>}

    {status?.projectId === projectId && status.enabled && status.bankId && api.memoryConsolidation &&
      <MemoryConsolidation key={projectId+'-'+status.bankId} load={api.memoryConsolidation} projectId={projectId}
        ready={status.pairedProject && status.relay.running && !busy} />}

    {status?.projectId === projectId && status.enabled && status.standingAgreement && api.setStandingAgreement &&
      <StandingEditor key={status.standingAgreement.revision} agreement={status.standingAgreement} busy={busy}
        save={text => void act(() => api.setStandingAgreement!({ projectId, expectedRevision: status.standingAgreement!.revision,
          text, confirm: 'user-authored' }), false)} />}

    {configured && api.listProjectKnowledgePages && <div className="stack" aria-label="知识页">
      <div className="row"><strong>知识页</strong><span className="project-memory-meta">Hindsight 根据记忆自动整理，有新记忆后最多每 6 小时更新一次</span></div>
      <div className="project-memory-actions" role="tablist" aria-label="知识页列表">
        {PROJECT_KNOWLEDGE_PAGES.map((item) => <button key={item.id} type="button" role="tab" aria-selected={pageId === item.id}
          className={pageId === item.id ? 'primary-button' : 'ghost-button'} onClick={() => { setPageId(item.id); setPageNotice('') }}>{item.title}</button>)}
      </div>
      {pagesError && <p className="error-note" role="alert">{pagesError}</p>}
      {knowledge && <article className="agent-evidence-card" aria-label={knowledge.title}>
        {knowledge.content.trim()
          ? <ConversationBody message={{ id: `knowledge-${knowledge.id}`, role: 'assistant', text: knowledge.content, format: 'markdown', createdAt: knowledge.refreshedAt ?? '' }} showFormatToggle={false} />
          : <p className="empty-note">还没有内容。积累了相关记忆后会自动整理；删除或修改记忆后会先清空，再重新整理。</p>}
        <small className="project-memory-meta">{[knowledge.refreshedAt ? `整理于 ${time(knowledge.refreshedAt)}` : '', knowledge.stale ? '有新记忆，稍后更新' : '',
          knowledge.failedAt ? '最近一次整理失败，保留上一版' : '', knowledge.id === 'essentials' && knowledge.content.trim() ? (knowledge.contextReview?.approved ? '已允许作为项目上下文，至 '+time(knowledge.contextReview.expiresAt!) : '这份摘要只供阅读，核对并确认后才会随任务发送') : ''].filter(Boolean).join(' · ')}</small>
        <div className="project-memory-actions">
          {knowledge.contextReview && api.reviewProjectMemory && status?.enabled && <button type="button" className="ghost-button"
            disabled={busy} onClick={()=>void act(()=>api.reviewProjectMemory!({ projectId, memoryId:'devflow-essentials',
            action:knowledge.contextReview!.approved?'quarantine':'confirm',expectedRevision:knowledge.contextReview!.expectedRevision }))}>
            {knowledge.contextReview.approved?'停止附加本版':'允许附加本版 30 天'}</button>}
          {api.refreshProjectKnowledgePage && <button type="button" className="ghost-button" disabled={busy || !status?.enabled}
            onClick={() => void refreshKnowledgePage(knowledge.id)}>立即整理</button>}
          <button type="button" className="ghost-button" disabled={busy} onClick={() => { setPageNotice(''); void loadPages() }}>重新读取</button>
          <span className="project-memory-meta">整理会调用模型，计入团队预算。</span>
        </div>
        {pageNotice && <p className="project-memory-meta" role="status">{pageNotice}</p>}
      </article>}
      {pages?.unavailableReason && <p className="project-memory-meta">{pages.unavailableReason}</p>}
    </div>}

    {configured && <div className="stack" aria-label="已学到的记忆">
      <div className="project-memory-actions" role="tablist" aria-label="记忆类型">
        {KINDS.map((item) => <button key={item.kind} type="button" role="tab" disabled={busy} aria-selected={kind === item.kind}
          className={kind === item.kind ? 'primary-button' : 'ghost-button'} onClick={() => { setKind(item.kind); setOffset(0); setEditing(undefined) }}>{item.label}</button>)}
      </div>
      <form className="project-memory-search" role="search" onSubmit={(event) => { event.preventDefault(); if (!busy) { setQuery(search.trim()); setOffset(0) } }}>
        <input className="input" aria-label="搜索记忆" type="search" value={search} placeholder="按文字搜索" onChange={(event) => setSearch(event.target.value)} />
        <button type="submit" className="ghost-button">搜索</button>
      </form>
      {listError && <p className="error-note" role="alert">{listError}</p>}
      {page && page.items.length === 0 && <p className="empty-note">{query ? '没有匹配的记忆。' : kindInfo.empty}</p>}
      {kind === 'observation' && <p className="empty-note">观察由 Hindsight 从来源归纳。要更正或删除依据，请在「事实」或「经历」中修改，或在「最近的来源」中忘记整段来源。</p>}
      {page && page.items.length > 0 && <ul className="project-memory-list" aria-label="记忆列表">
        {page.items.map((item) => <li key={item.id} className="agent-evidence-card">
          {editing?.id === item.id ? <>
            <textarea className="input" aria-label="编辑记忆内容" value={editing.text} rows={3} disabled={busy} onChange={(event) => setEditing({ ...editing, text: event.target.value })} />
            {editing.expectedRevision !== item.expectedRevision && <p className="error-note">这条记忆已更新。请复制草稿，取消后核对新版本。</p>}
            <div className="project-memory-actions">
              <button type="button" className="ghost-button" disabled={busy || !editing.text.trim() || editing.expectedRevision !== item.expectedRevision}
                onClick={() => void act(() => api.updateProjectMemory!({ projectId, memoryId: item.id, expectedRevision:editing.expectedRevision,text: editing.text }))}>保存修改</button>
              <button type="button" className="ghost-button" disabled={busy} onClick={() => setEditing(undefined)}>取消</button>
            </div>
          </> : <p>{item.text}</p>}
          <small className="project-memory-meta">{[item.date, item.source ? `${SOURCE_LABEL[item.source.sourceKind]}：${item.source.title}` : '', item.editedAt ? '已手动修改' : '']
            .filter(Boolean).join(' · ')}</small>
          <small className="project-memory-meta">{reviewStatus(item)}</small>
          {api.reviewProjectMemory && status?.enabled && item.expectedRevision && editing?.id!==item.id &&
            <div className="project-memory-actions">
              {item.kind!=='observation' && item.source && <button type="button" className="ghost-button" disabled={busy}
                onClick={()=>void act(()=>api.reviewProjectMemory!({projectId,memoryId:item.id,action:'confirm',expectedRevision:item.expectedRevision!}))}>
                确认有效 30 天</button>}
              {item.review?.state!=='quarantined' && <button type="button" className="ghost-button" disabled={busy}
                onClick={()=>void act(()=>api.reviewProjectMemory!({projectId,memoryId:item.id,action:'quarantine',expectedRevision:item.expectedRevision!}))}>隔离</button>}
            </div>}
          {status?.enabled && item.kind !== 'observation' && item.expectedRevision && editing?.id !== item.id && <div className="project-memory-actions">
            <button type="button" className="ghost-button" disabled={busy} onClick={() => setEditing({ id: item.id, text: item.text, expectedRevision: item.expectedRevision! })}>编辑</button>
            <button type="button" className="ghost-button" disabled={busy}
              onClick={() => void act(() => api.forgetProjectMemory!({ projectId, memoryId: item.id, expectedRevision:item.expectedRevision! }))}>删除</button>
          </div>}
        </li>)}
      </ul>}
      {page && (page.offset > 0 || pageEnd < page.total) && <div className="project-memory-actions">
        <button type="button" className="ghost-button" disabled={busy || page.offset === 0} onClick={() => setOffset(Math.max(0, page.offset - page.limit))}>上一页</button>
        <span>{page.offset + 1}–{pageEnd} / {page.total}</span>
        <button type="button" className="ghost-button" disabled={busy || pageEnd >= page.total} onClick={() => setOffset(pageEnd)}>下一页</button>
      </div>}
    </div>}

    {status?.enabled && status.feedback && <details>
      <summary>编码明确引用的记忆 · {status.feedback.passed+status.feedback.failed} 次</summary>
      <p>关联修改通过独立验收 {status.feedback.passed} 次，未通过 {status.feedback.failed} 次。待核对的隔离项 {status.feedback.isolated} 条。</p>
      <small>统计最近 128 次提交引用。仅检索未引用的不计入。验收结果用于排查，不能单独证明某条记忆正确或错误。</small>
    </details>}
    {status?.enabled && status.lastSearch && <details>
      <summary>最近一次讨论检索 · {status.lastSearch.elapsedMs} ms</summary>
      <p>{{ hits:'主查询已命中', empty:'主查询无匹配', timeout:'主查询超时', failed:'主查询失败' }[status.lastSearch.primary]}，
        {{ unused:'未启用补查',hits:'从有效事实中补查到记录',empty:'有效事实补查无匹配',timeout:'补查超时',failed:'补查失败' }[status.lastSearch.fallback]}。
        共返回 {status.lastSearch.returned} 条。</p>
      {!!status.lastSearch.withheld && <p>已排除 {status.lastSearch.withheld} 条无法核验或已失效的候选。</p>}
      {status.lastSearch.sourceMatch && <p>当时的已入库讨论中，用户原文包含查询词。此次没有找到对应事实，可能与抽取或检索范围有关。</p>}
      <small>补查范围为本项目近期讨论关联的有效事实。只保留本次应用运行期间的状态，不保存检索词。</small>
    </details>}

    {status?.enabled && status.lastRecall && <details>
      <summary>最近一次自动召回 · {status.lastRecall.elapsedMs} ms</summary>
      <p>共 {status.lastRecall.queries} 个查询，返回上限合计 {status.lastRecall.tokenLimit} tokens。收到 {status.lastRecall.candidates} 条，合并后 {status.lastRecall.uniqueItems} 条，预算内可选 {status.lastRecall.fitItems} 条。</p>
      {!!status.lastRecall.withheld && <p>另有 {status.lastRecall.withheld} 条候选未通过来源或有效性检查。</p>}
      {status.lastRecall.primaryStatus === 'empty' && <p>主查询没有匹配的记忆。</p>}
      {status.lastRecall.rerankStatus && <p>本机重排{status.lastRecall.rerankMethod === 'lexical' ? '（关键词）' : status.lastRecall.rerankMethod === 'similarity' ? '（句向量）' : ''} · {{
        reranked: '已完成', rerank_skipped: '已跳过，使用初排', rerank_timeout: '超时，已回退初排', rerank_failed: '失败，已回退初排',
      }[status.lastRecall.rerankStatus]} · {status.lastRecall.rerankCandidates ?? 0} 条候选 · {status.lastRecall.rerankMs ?? 0} ms</p>}
      {status.lastRecall.rerankBypass === 'cooldown' && <p>句向量服务连续失败，已暂时跳过。约 {Math.ceil((status.lastRecall.rerankRetryMs ?? 0) / 1000)} 秒后可在下一次召回时重新尝试。</p>}
      {status.lastRecall.rerankBypass === 'busy' && <p>句向量服务正在处理其他查询，初排结果仍可用。</p>}
      {status.lastRecall.rerankBypass === 'unavailable' && <p>本机暂时无法生成句向量，已保留初排结果。</p>}
      {status.lastRecall.rerankBypass === 'deadline' && <p>剩余时间不足，已保留初排结果。</p>}
      {status.lastRecall.rerankProbe && <p>本次尝试恢复句向量重排。</p>}
      {status.lastRecall.primaryFailed ? <p role="status">{status.lastRecall.primaryStatus === 'timeout' ? '主查询超时' : '主查询失败'}，本次未使用召回结果。</p> :
        status.lastRecall.failedQueries > 0 && <p role="status">{status.lastRecall.failedQueries} 个子查询失败，其余结果仍可用。</p>}
      {!!status.lastRecall.literalPromotions && <p>有 {status.lastRecall.literalPromotions} 个查询将完整标识符匹配的记录排到首位。请结合来源核对当前值。</p>}
      {!!status.lastRecall.revisionPromotions && <p>有 {status.lastRecall.revisionPromotions} 个查询优先展示了提到变更的摘要。旧记录仍在候选中。</p>}
      {status.lastRecall.conflictingIds > 0 && <p>已排除 {status.lastRecall.conflictingIds} 个版本不一致的记忆 ID。</p>}
      <small>候选数量按入口预算计算。最终发送内容还受约定页和模型上下文限制。仅在本次应用运行期间保留统计。</small>
    </details>}

    {status?.conversationBackfill && <p className="project-memory-meta">
      正在补回较早长讨论的完整内容：还有 {status.conversationBackfill.remainingSegments} 段，每次启动补发一部分。
    </p>}

    {status && status.recent.length > 0 && <details>
      <summary>最近的来源（{status.recent.length}）</summary>
      <ul className="project-memory-list" aria-label="最近的记忆来源">
        {status.recent.map((document) => <li key={document.id} className="project-memory-actions">
          <span>{SOURCE_LABEL[document.sourceKind]}：{document.title} · {STATUS_LABEL[document.status]}</span>
          {document.lastError && document.lastError !== document.lastRelayFailure?.marker && <small className="project-memory-meta">{document.lastError}</small>}
          {document.lastRelayFailure && <small className="project-memory-meta">
            {document.status === 'retained' ? '重试已成功。' : ''}上次中继失败 · {relayDescription(document.lastRelayFailure.marker)} · 入库操作 {document.lastRelayFailure.operationId}
          </small>}
          {document.status !== 'deleted' && document.status !== 'delete_pending' && <button type="button" className="ghost-button" disabled={busy}
            onClick={() => void act(() => api.forgetProjectMemorySource!({ projectId, documentId: document.id }))}>忘记此来源</button>}
        </li>)}
      </ul>
    </details>}

    {status?.transportAvailable && <details>
      <summary>Hindsight 部署设置</summary>
      <p className="project-memory-meta">
        Hindsight 的模型地址设为 <code>{status.relay.hindsightBaseUrl}</code>，并把 <code>deploy/hindsight/.env</code> 的 <code>DEVFLOW_MEMORY_RELAY_TOKEN</code>
        设为{status.relay.tokenFile ? <> <code>{status.relay.tokenFile}</code> 中的令牌</> : '启动桌面端时使用的同一个令牌'}。
        中继{status.relay.running ? '运行中' : '未运行'}，端口 {status.relay.port}。
      </p>
    </details>}
    {error && <p className="error-note" role="alert">{error}</p>}
  </section>
}
