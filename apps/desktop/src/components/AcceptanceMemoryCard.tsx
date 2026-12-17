import { useEffect, useRef, useState } from 'react'
import type { AcceptanceMemory, AcceptanceMemoryResult, AcceptanceMemoryTarget } from '../../electron/acceptance-memory'
import { ReviewDialog } from './ReviewDialog'
import { ipcErrorMessage } from '../app/ipc-error'

type Props = { call: AcceptanceMemory; target: AcceptanceMemoryTarget; onManage?: (() => void) | undefined }
type Available = Extract<AcceptanceMemoryResult, { state: 'available' }>
const labels: Record<Available['bundle'], string> = {
  changed: '材料已变化', missing: '暂无记录', queued: '等待写入', submitted: '写入中', retained: '已写入',
  excluded: '仅本地保留', failed: '写入失败', delete_pending: '正在忘记', deleted: '已忘记',
}

export function AcceptanceMemoryCard(props: Props) {
  const { projectId, runId, nodeId, version } = props.target
  return <MemoryReceipt key={JSON.stringify([projectId, runId, nodeId, version])} {...props} />
}

function MemoryReceipt({ call, target, onManage }: Props) {
  const snapshot = useRef(target).current
  const [info, setInfo] = useState<AcceptanceMemoryResult>()
  const [reading, setReading] = useState(true)
  const [refresh, setRefresh] = useState(0)
  const [dialog, setDialog] = useState<Available>()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  const alive = useRef(false)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  useEffect(() => {
    if (dialog) return
    let active = true
    setReading(true)
    void call({ type: 'read', target: snapshot }).then(receipt => {
      if (!active) return
      setInfo(receipt)
      setError('')
    }).catch(() => {
      if (!active) return
      setInfo(undefined)
      setError('暂时无法核对这次验收的记忆状态，请刷新重试。')
    }).finally(() => { if (active) setReading(false) })
    return () => { active = false }
  }, [call, refresh, snapshot])
  const checks = useRef(0)
  useEffect(() => {
    if (reading || dialog || info?.state !== 'available') return
    const waiting = [info.bundle, info.lesson].some(value => ['queued', 'submitted', 'delete_pending'].includes(value))
    if (!waiting) { checks.current = 0; return }
    const delay = [3000, 8000, 15000][checks.current]
    if (!delay) return
    const timer = setTimeout(() => {
      checks.current++
      setRefresh(value => value + 1)
    }, delay)
    return () => clearTimeout(timer)
  }, [reading, dialog, info])
  async function save() {
    if (!dialog || pending.current || !text.trim()) return
    pending.current = true
    setBusy(true)
    setError('')
    try {
      const response = await call({ type: 'save', target: snapshot, stamp: dialog.stamp, text: text.trim() })
      if (!alive.current) return
      if (response.state !== 'available' || response.lesson === 'missing') throw Error('未能确认保存结果。')
      checks.current = 0
      setInfo(response)
      setText('')
      setDialog(undefined)
    } catch (problem) {
      if (alive.current) setError(ipcErrorMessage(problem, '未能保存复盘，请返回并刷新记忆状态。'))
    } finally {
      pending.current = false
      if (alive.current) setBusy(false)
    }
  }
  const write = info?.state === 'available' && info.lesson === 'missing' &&
    !['delete_pending', 'deleted', 'changed'].includes(info.bundle)
  return <section className="acceptance-memory" aria-label="本次验收的项目记忆">
    <div className="compact-row"><strong>项目记忆</strong>
      <button type="button" className="text-button" disabled={reading || busy}
        onClick={() => { checks.current = 0; setRefresh(value => value + 1) }}>刷新记忆状态</button>
    </div>
    <div role="status">
      {reading && !info && <span>正在核对验收记录…</span>}
      {info?.state === 'disabled' && <span>当前项目记忆未开启或身份已变化，请先到知识页核对设置。</span>}
      {info?.state === 'unverified' && <span>无法唯一确认获批的验收材料，请核对本机任务记录。</span>}
      {info?.state === 'available' && <dl>
        <div><dt>验收材料</dt><dd>{labels[info.bundle]}</dd></div>
        <div><dt>个人复盘</dt><dd>{info.lesson === 'missing' ? '未填写' : labels[info.lesson]}</dd></div>
      </dl>}
    </div>
    {!dialog && error && <p role="alert">{error}</p>}
    <div className="compact-row">
      {info?.state === 'available' && write && <button type="button" className="ghost-button" disabled={reading}
        onClick={() => { setError(''); setDialog(info) }}>写下复盘</button>}
      {onManage && <button className="text-button" type="button" onClick={onManage}>查看项目记忆</button>}
    </div>
    {dialog && <ReviewDialog title="留下本次经验" confirmLabel="确认保存经验" onConfirm={() => void save()}
      disabled={busy || !text.trim()} cancelDisabled={busy}
      onCancel={() => { setDialog(undefined); setError('') }}>
      <p>这条复盘会作为当前项目中你的个人记忆，供后续相关任务参考。它不会更改审批、测试标准或团队规范。</p>
      <label>给下次开发的经验
        <textarea aria-label="给下次开发的经验" placeholder="例如，修改默认色时，也要检查浅色和暗色主题下文字的可读性。"
          value={text} onChange={event => { setText(event.target.value); setError('') }} disabled={busy} maxLength={1200} />
      </label>
      <p className="meta">确认后，这段文字会进入已配置的项目记忆服务，可能产生模型费用。请移除敏感信息。验收材料按原有设置单独处理。</p>
      {error && <p role="alert">{error}</p>}
    </ReviewDialog>}
  </section>
}
