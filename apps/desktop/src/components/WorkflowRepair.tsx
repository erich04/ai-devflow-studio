import { useEffect, useRef, useState } from 'react'
import {
  composeRepairRequest, readRepairReference, type RepairBrief, type WorkflowRun,
} from '@ai-devflow/shared'
import type { RepairResult, RepairTarget, WorkflowRepair } from '../../electron/workflow-repair'
import { ipcErrorMessage } from '../app/ipc-error'
import { CaseDownload } from './CaseDownload'
import type { ReviewDraft } from '../app/acceptance-links'
import { ReviewDialog } from './ReviewDialog'
import './workflow-repair.css'

type Preview = Extract<RepairResult, { type: 'preview' }>
type Handoff = Extract<RepairResult, { type: 'handoff' }>

export type RepairHost = {
  call: WorkflowRepair
  canReturnAcceptance: boolean
  onCreated(run: WorkflowRun): Promise<void>
}

function handoffMatches(result: Handoff, preview: Preview, brief: RepairBrief) {
  return preview.plan.route === 'team' && result.projectId === preview.plan.projectId &&
    result.brief.text === brief.text
}

export function RepairDialog({ call, target, onCancel, onCreated, draft }: Pick<RepairHost, 'call' | 'onCreated'> & {
  target: RepairTarget
  draft?: ReviewDraft | undefined
  onCancel(): void
}) {
  const [preview, setPreview] = useState<Preview>()
  const [reason, setReason] = useState('')
  const [items, setItems] = useState<number[]>([])
  const [checked, setChecked] = useState<RepairBrief>()
  const [handoff, setHandoff] = useState<Handoff>()
  const [error, setError] = useState('')
  const [copyStatus, setCopyStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const sending = useRef(false)
  const alive = useRef(false)
  const displayed = useRef<HTMLPreElement>(null)
  useEffect(() => {
    if (checked) {
      const body = displayed.current?.closest('.workflow-confirm-body')
      if (body) body.scrollTop = 0
      displayed.current?.focus({ preventScroll: true })
    }
  }, [checked, handoff])
  const pending = useRef<Promise<RepairResult> | null>(null)
  useEffect(() => {
    alive.current = true
    let active = true
    pending.current ??= call({ type: 'preview', target })
    void pending.current.then(result => {
      if (!active) return
      if (result.type !== 'preview') throw Error('无法核对返修来源。')
      if (draft) {
        if (draft.commit !== result.plan.commit || draft.revisionDigest !== result.plan.approvalDigest)
          throw Error('交付提交或验收标准已变化，请返回后重新核对。')
        const selected = draft.items.map(item => result.plan.items.findIndex(candidate => candidate.type === 'criterion' &&
          candidate.label === item.id && candidate.text === item.text.replace(/\s+/gu, ' ').trim()))
        if (!selected.length || selected.some(index => index < 0))
          throw Error('部分标准无法安全带入，请返回后从验收记录手动发起返修。')
        setItems(selected)
        setReason(draft.reason)
      } else {
        setItems(result.plan.items.flatMap((entry, index) => entry.type === 'issue' ? [index] : []))
      }
      setPreview(result)
    }).catch(err => {
      if (active) setError(ipcErrorMessage(err, '无法核对返修来源，请刷新后重试。'))
    })
    return () => { active = false; alive.current = false }
  }, [call, target, draft])
  const plan = preview?.plan
  const team = plan?.route === 'team'
  async function confirm() {
    if (!preview || handoff || sending.current) return
    setError('')
    const selection = { reason, items }
    try {
      if (!checked) {
        setChecked(composeRepairRequest(preview.plan, selection))
        return
      }
      sending.current = true
      setBusy(true)
      const result = await call({ type: 'confirm', target, stamp: preview.stamp, selection })
      if (!alive.current) return
      if (result.type === 'created' && !team) {
        await onCreated(result.run)
        if (alive.current) onCancel()
      } else if (result.type === 'handoff' && handoffMatches(result, preview, checked)) {
        setHandoff(result)
      } else throw Error('无法核对返修结果。请检查任务列表后再重试。')
    } catch (err) {
      if (alive.current) setError(ipcErrorMessage(err, '未能核对返修结果，请刷新任务列表。'))
    } finally {
      sending.current = false
      if (alive.current) setBusy(false)
    }
  }
  return <ReviewDialog title={handoff ? '团队返修单已生成' : checked ? '确认返修内容' : '发起返修'}
    confirmLabel={!preview || handoff ? undefined : !checked ? '核对返修单' : team ? '生成团队返修单' : '创建本地返修任务'}
    disabled={busy || !reason.trim()} cancelDisabled={busy}
    onCancel={onCancel} onConfirm={() => void confirm()}
    secondary={checked && !handoff && <button type="button" disabled={busy} className="ghost-button"
      onClick={() => { setChecked(undefined); setError('') }}>返回编辑</button>}>
    {!plan && !error && <p role="status">正在核对原任务、审查和测试记录…</p>}
    {plan && <>
      <strong>{plan.title} · 任务 v{plan.version} · {plan.stage === 'test' ? '测试' : '业务验收'}</strong>
      {handoff ? <>
        <p>尚未提交。请下载或复制返修单，在 Web 的「团队请求」中导入并核对。团队提交后可在桌面端领取，原任务和 PR 保留。</p>
        <div className="repair-actions">
          <CaseDownload name="devflow-repair.txt" content={handoff.brief.text}>下载返修单</CaseDownload>
          <button type="button" className="ghost-button" onClick={async () => {
            try {
              await navigator.clipboard.writeText(handoff.brief.text)
              setCopyStatus('已复制整份返修单。')
            } catch { setCopyStatus('无法写入剪贴板，请选中下方全文复制。') }
          }}>复制返修单</button>
          {handoff.url && <a className="primary-button" href={handoff.url} target="_blank" rel="noopener noreferrer">打开 Web 团队请求</a>}
        </div>
        {copyStatus && <p role="status">{copyStatus}</p>}
      </> : <p>{team
        ? '先生成返修单，再到 Web 由团队提交。此处不会上传内容。'
        : '从需求澄清开始一项新的本地任务，保留原记录。'} 这一步不改代码，也不调用模型。</p>}
      {checked ? <pre ref={displayed} className="workflow-confirm-text" tabIndex={0} data-raw-material>{checked.text}</pre>
        : <>
          <label>返修原因<textarea aria-label="返修原因" maxLength={3000} value={reason}
            placeholder="描述实际结果、期望行为和复现条件，请勿填写密钥或本地路径。"
            onChange={event => { setReason(event.target.value); setError('') }} /></label>
          {!!plan.items.length && <fieldset className="repair-items">
            <legend>带给下一轮核对的内容</legend>
            {plan.items.map((entry, index) => <label key={index}>
              <input type="checkbox" checked={items.includes(index)} onChange={event => {
                setItems(event.target.checked ? [...items, index].sort((a, b) => a - b) : items.filter(i => i !== index))
                setError('')
              }} />
              <span><b>{entry.label}</b>　{entry.text}</span>
            </label>)}
          </fieldset>}
          {plan.reviewUnavailable && <p>无法确认审查意见对应当前验收材料，已略过。请对照原记录补充返修原因。</p>}
          {!!plan.omitted && <p>有 {plan.omitted} 项过长或不适合直接带入，请对照原任务补充。</p>}
        </>}
    </>}
    {error && <p className="task-status-reminder" role="alert">{error}</p>}
  </ReviewDialog>
}

/** A reference in the editable request is a navigation aid, never evidence or approval. */
export function RepairLinks({ run, runs, teamId, onOpen }: {
  run: WorkflowRun; runs: WorkflowRun[]; teamId?: string | undefined; onOpen(id: string): void
}) {
  const source = (item: WorkflowRun) => {
    if (item.projectId !== run.projectId || !item.request) return
    const ref = readRepairReference(item.request)
    if (ref && ref.runId !== item.id && ref.projectId === (ref.route === 'team' ? teamId : run.projectId)) return ref
  }
  const ref = source(run)
  const parent = ref && runs.find(item => item.id === ref.runId && item.projectId === run.projectId)
  const repairs = runs.filter(item => source(item)?.runId === run.id)
  if (!parent && !repairs.length) return null
  return <nav className="repair-links" aria-label="返修关联">
    {parent && ref && <>
      <button type="button" className="text-button" onClick={() => onOpen(parent.id)}>返修自 {parent.title} · v{ref.version}</button>
      {parent.version !== ref.version && <span>原任务已更新</span>}
      <details><summary>对照返修要求</summary>
        <pre className="workflow-confirm-text" data-raw-material>{run.request}</pre>
      </details>
    </>}
    {repairs.map(item => <button key={item.id} type="button" className="text-button"
      onClick={() => onOpen(item.id)}>关联返修 · {item.title} · v{item.version}</button>)}
  </nav>
}
