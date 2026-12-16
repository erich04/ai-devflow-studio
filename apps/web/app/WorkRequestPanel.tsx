'use client'

import { studioHref, taskHref } from './studio-navigation'
import { useEffect, useRef, useState } from 'react'
import {
  parseWorkRequestRecord, isCurrentTeamRepair, readRepairReference, readTeamRepair, type RepairReference,
  type WorkRequest,
} from '@ai-devflow/shared'

type PanelState = {
  projectId: string
  workRequests: WorkRequest[]
  status: 'idle' | 'creating' | 'ready' | 'error'
  message: string
}

type Source = { id: string; projectId: string; version: number; stage: string; status: string; title: string }

function sourceProblem(ref: RepairReference, sources: Source[]) {
  const source = sources.find(s => s.id === ref.runId && s.projectId === ref.projectId)
  if (!source) return '找不到来源任务。请先同步桌面端，在 Web 刷新后重试。'
  if (!isCurrentTeamRepair(ref, source.projectId, source))
    return '来源任务已更新。请从桌面端核对后重新生成返修单。'
}

type WorkRequestPanelProps = {
  sources?: Source[]
  projectId: string
  initialWorkRequests: WorkRequest[]
  createIdempotencyKey?: () => string
}

const INVALID_RESPONSE_MESSAGE = '团队请求服务返回了无法核对的结果，请刷新后确认是否已创建。'
const REPAIR_CONFLICT = '团队请求创建失败。请刷新确认是否已经创建，核对来源任务后重新导入。'
const CREATION_FAILED_MESSAGE = '团队请求创建失败，请重试。'

/** Display only; the stored status values stay unchanged. */
const statusLabels: Record<WorkRequest['status'], string> = {
  open: '待领取',
  claim_pending: '领取中',
  materialized: '已生成开发任务',
  cancelled: '已取消',
  expired: '已过期',
}

function defaultIdempotencyKey(): string {
  return `work-request:${globalThis.crypto.randomUUID()}`
}

function initialState(
  projectId: string,
  workRequests: WorkRequest[],
): PanelState {
  return {
    projectId,
    workRequests: workRequests.filter((item) => item.projectId === projectId),
    status: 'idle',
    message: '',
  }
}

function parseCreateResponse(value: unknown, projectId: string): WorkRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(INVALID_RESPONSE_MESSAGE)
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  if (
    keys.length !== 3 ||
    keys[0] !== 'outcomeCode' ||
    keys[1] !== 'replayed' ||
    keys[2] !== 'workRequest' ||
    record.outcomeCode !== 'created' ||
    typeof record.replayed !== 'boolean'
  ) {
    throw new Error(INVALID_RESPONSE_MESSAGE)
  }

  try {
    const workRequest = parseWorkRequestRecord(record.workRequest)
    if (workRequest.projectId !== projectId) {
      throw new Error('project mismatch')
    }
    return workRequest
  } catch {
    throw new Error(INVALID_RESPONSE_MESSAGE)
  }
}

export function WorkRequestPanel({
  projectId,
  initialWorkRequests,
  sources,
  createIdempotencyKey = defaultIdempotencyKey,
}: WorkRequestPanelProps) {
  const [state, setState] = useState(() => initialState(projectId, initialWorkRequests))
  const [title, setTitle] = useState('')
  const [request, setRequest] = useState('')
  const [idempotencyKey, setIdempotencyKey] = useState(createIdempotencyKey)
  const importVersion = useRef(0)
  const [repair, setRepair] = useState<RepairReference>()
  const [importError, setImportError] = useState('')
  const currentProjectId = useRef(projectId)
  const requestVersion = useRef(0)
  const idFactory = useRef(createIdempotencyKey)
  currentProjectId.current = projectId
  idFactory.current = createIdempotencyKey

  useEffect(() => {
    requestVersion.current += 1
    importVersion.current += 1
    setRepair(undefined)
    setImportError('')
    setState(initialState(projectId, initialWorkRequests))
    setTitle('')
    setRequest('')
    setIdempotencyKey(idFactory.current())
  }, [projectId, initialWorkRequests])

  const visibleState =
    state.projectId === projectId
      ? state
      : initialState(projectId, initialWorkRequests)

  const creating = visibleState.status === 'creating'
  const hasDraft = !!(title || request)
  const currentRef = readRepairReference(request)
  const reference = repair ?? currentRef
  const matches = sources && reference?.route === 'team' && reference.projectId === projectId
    ? sources.find(s => s.id === reference.runId && s.projectId === projectId) : undefined
  function repairProblem() {
    if (!sources || !reference) return
    if (reference.projectId !== projectId || reference.route !== 'team') return '返修单与当前团队项目不匹配。'
    const problem = sourceProblem(reference, sources)
    if (problem) return problem
    if (JSON.stringify(reference) !== JSON.stringify(currentRef))
      return '返修来源已更改，请恢复来源行或重新导入。'
    try {
      readTeamRepair(title + '\n\n' + request, projectId)
    } catch {
      return '请保留返修标题前缀、来源行并移除敏感信息。'
    }
    if (visibleState.workRequests.some(w => !['cancelled', 'expired'].includes(w.status) && w.request === request.trim()))
      return '已有相同的团队请求，请在列表中查看进度。'
  }
  const problem = repairProblem()
  function editDraft() {
    importVersion.current += 1
    setImportError('')
    if (visibleState.status === 'error') setIdempotencyKey(idFactory.current())
    if (visibleState.status !== 'idle') setState(current => ({ ...current, status: 'idle', message: '' }))
  }
  async function importRepair(value: string | File) {
    if (!sources || creating) return
    if (hasDraft) {
      setImportError('当前有未提交的内容，请先保存或清空再导入。')
      return
    }
    editDraft()
    const attempt = importVersion.current
    try {
      if (typeof value !== 'string' && value.size > 40_960) throw Error('文件过大。请使用桌面端生成的返修单。')
      const text = typeof value === 'string' ? value : await Promise.resolve().then(() => value.text()).catch(() => '')
      if (attempt !== importVersion.current || currentProjectId.current !== projectId) return
      const brief = readTeamRepair(text, projectId)
      const ref = readRepairReference(brief.request)!
      const reason = sourceProblem(ref, sources)
      if (reason) { setImportError(reason); return }
      setRepair(ref)
      setTitle(brief.title)
      setRequest(brief.request)
      setIdempotencyKey(idFactory.current())
    } catch (error) {
      if (attempt === importVersion.current)
        setImportError(error instanceof Error ? error.message : '请检查文件格式后重试。')
    }
  }

  async function submitWorkRequest() {
    if (creating || problem || !title.trim() || !request.trim()) {
      return
    }

    importVersion.current += 1
    const requestProjectId = projectId
    const currentRequestVersion = requestVersion.current + 1
    requestVersion.current = currentRequestVersion
    setState((current) => ({
      ...current,
      projectId: requestProjectId,
      status: 'creating',
      message: '',
    }))

    try {
      const response = await fetch('/api/work-requests', {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          projectId: requestProjectId,
          title,
          request,
          idempotencyKey,
          expiresAt: null,
        }),
      })
      if (!response.ok) {
        if (reference && response.status === 409) throw new Error(REPAIR_CONFLICT)
        throw new Error(CREATION_FAILED_MESSAGE)
      }
      const workRequest = parseCreateResponse(
        await response.json().catch(() => {
          throw new Error(INVALID_RESPONSE_MESSAGE)
        }),
        requestProjectId,
      )
      if (
        currentProjectId.current !== requestProjectId ||
        requestVersion.current !== currentRequestVersion
      ) {
        return
      }

      setState((current) => ({
        projectId: requestProjectId,
        workRequests: [
          workRequest,
          ...current.workRequests.filter((item) => item.id !== workRequest.id),
        ],
        status: 'ready',
        message: '团队请求已创建。已配对的桌面端现在可以领取。',
      }))
      setRepair(undefined)
      setTitle('')
      setRequest('')
      setIdempotencyKey(idFactory.current())
    } catch (error) {
      if (
        currentProjectId.current !== requestProjectId ||
        requestVersion.current !== currentRequestVersion
      ) {
        return
      }
      setState((current) => ({
        ...current,
        projectId: requestProjectId,
        status: 'error',
        // Only this panel's own copy is shown; transport errors (e.g. a failed fetch) are not.
        message:
          error instanceof Error && [INVALID_RESPONSE_MESSAGE, REPAIR_CONFLICT].includes(error.message)
            ? error.message
            : CREATION_FAILED_MESSAGE,
      }))
    }
  }

  return (
    <section className={`work-request-panel${visibleState.workRequests.length === 0 ? ' work-request-panel--empty' : ''}`} id="work-request" aria-label="团队请求">
      <div>
        <span>需求入口</span>
        <h2>团队请求</h2>
        <p>桌面端领取请求后会生成本地开发任务。也可进入<a href={studioHref(projectId, 'settings', 'queue')}>云端执行队列</a>，在 native 任务中关联来源。</p>
      </div>
      <div className="work-request-intake">
        {sources && (
          <div className="request-repair">
            {repair ? (
              <button type="button" disabled={creating} onClick={() => {
                editDraft()
                setRepair(undefined)
                setRequest('')
                setTitle('')
                setIdempotencyKey(idFactory.current())
              }}>清空返修单</button>
            ) : (
              <label>
                导入返修单
                <input type="file" aria-label="导入返修单" accept=".txt,text/plain" disabled={creating}
                  onChange={event => {
                    const file = event.currentTarget.files?.[0]
                    event.currentTarget.value = ''
                    if (file) void importRepair(file)
                  }} />
              </label>
            )}
            {matches && reference ? (
              <span>{matches.title} · v{reference.version}　
                <a href={taskHref(projectId, matches.id)}>查看原任务</a>
              </span>
            ) : <span>也可在空白的需求说明中粘贴整份返修单。</span>}
            {repair && <span>核对后创建独立请求，原任务和审批记录保持不变。</span>}
            {(problem || importError) && <span role="alert">{problem || importError}</span>}
          </div>
        )}
        <form onSubmit={(event) => {
          event.preventDefault()
          void submitWorkRequest()
        }}>
          <label>
            <span>标题</span>
            <input
              aria-label="团队请求标题"
              maxLength={200}
              value={title}
              disabled={creating}
              onChange={(event) => { editDraft(); setTitle(event.target.value) }}
            />
          </label>
          <label>
            <span>需求说明</span>
            <textarea
              aria-label="团队请求需求说明"
              maxLength={8_000}
              rows={reference ? Math.min(16, Math.max(8, request.split('\n').length + 3)) : 3}
              value={request}
              disabled={creating}
              onPaste={event => {
                if (!sources) return
                const value = event.clipboardData.getData('text/plain')
                if (/^返修 · [^\r\n]+\r?\n\r?\n/u.test(value.trimStart())) {
                  event.preventDefault()
                  void importRepair(value)
                }
              }}
              onChange={(event) => { editDraft(); setRequest(event.target.value) }}
            />
          </label>
          <button
            type="submit"
            disabled={
              creating || !!problem ||
              title.trim().length === 0 ||
              request.trim().length === 0
            }
          >
            {visibleState.status === 'creating' ? '创建中…' : '创建团队请求'}
          </button>
        </form>
        {visibleState.message ? <small role="status">{visibleState.message}</small> : null}
        {visibleState.workRequests.length === 0 ? <p className="work-request-empty">当前项目还没有团队请求。</p> : null}
      </div>
      {visibleState.workRequests.length > 0 ? (
        <div className="work-request-list">
          {visibleState.workRequests.map((item) => (
            <article key={item.id}>
              <div>
                <strong>{item.title}</strong>
                <span>{statusLabels[item.status] ?? item.status}</span>
              </div>
              <p>{item.request}</p>
              <small>v{item.version} · {item.id}</small>
            </article>
          ))}
        </div>
      ) : null}
    </section>
  )
}
