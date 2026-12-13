import { useCallback, useEffect, useRef, useState } from 'react'
import type { ConsolidationApi } from '../../electron/memory-consolidation-control'
import type { BankSnapshot, BankRecovery } from '../../electron/memory-consolidation-recovery'

function feedback(result: BankRecovery) {
  switch (result.status) {
    case 'changed':
      return '整合统计已变化，请按最新数字核对。'
    case 'busy':
      return '已有后台任务，稍后刷新查看。'
    case 'idle':
      return '当前没有需要整合的记忆。'
    case 'unconfirmed':
      return '未能确认本次提交。请先刷新，系统不会自动重发。'
    case 'submitted':
      return '已提交整合，请刷新核对结果。'
  }
}
export function MemoryConsolidation({
  load,
  projectId,
  ready,
}: {
  load: ConsolidationApi
  projectId: string
  ready: boolean
}) {
  const [snapshot, setSnapshot] = useState<BankSnapshot>()
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const version = useRef(0)
  const refresh = useCallback(
    async (expected?: BankSnapshot) => {
      const ticket = ++version.current
      setBusy(true)
      setNotice('')
      let submitted = false
      try {
        if (expected) {
          const { result } = await load({ action: 'resume', projectId, expected })
          if (ticket !== version.current) return
          if (!result) throw Error('missing recovery status')
          submitted = result.status === 'submitted'
          setNotice((result.reset ? '已重新排队 ' + result.reset + ' 条。' : '') + feedback(result))
        }
        const view = await load({ action: 'inspect', projectId })
        if (ticket !== version.current) return
        if (!view.snapshot) throw Error('missing counts')
        setSnapshot(view.snapshot)
      } catch {
        if (ticket !== version.current) return
        setSnapshot(undefined)
        setNotice(
          (submitted ? '已提交整合。' : expected ? '尚未确认整合结果。' : '') +
            '暂时无法核对状态，请检查项目配对和记忆服务后刷新。',
        )
      } finally {
        if (ticket === version.current) setBusy(false)
      }
    },
    [projectId, load],
  )
  useEffect(() => {
    void refresh()
    return () => {
      version.current++
    }
  }, [refresh])
  return (
    <div className="project-memory-meta" aria-label="记忆整合">
      {snapshot && (
        <span>
          整合失败 {snapshot.failed} 条 · 等待整合 {snapshot.pending} 条 · 后台任务 {snapshot.active} 个
        </span>
      )}
      <div className="project-memory-actions">
        <button type="button" className="ghost-button" disabled={busy} onClick={() => void refresh()}>
          刷新整合状态
        </button>
        {snapshot && (snapshot.failed > 0 || snapshot.pending > 0) && !snapshot.active && (
          <>
            <button
              type="button"
              className="ghost-button"
              disabled={busy || !ready}
              onClick={() => void refresh(snapshot)}
            >
              {snapshot.failed ? '重试整合' : '继续整合'}
            </button>
            <span>
              {ready ? '处理本项目待整合和失败的记忆，模型调用计入团队预算。' : '等待记忆中继和团队配对就绪。'}
            </span>
          </>
        )}
      </div>
      {notice && <span role="status">{notice}</span>}
    </div>
  )
}
