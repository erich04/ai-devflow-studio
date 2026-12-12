import { useEffect, useRef, useState } from 'react'
import type { CompactionProvenanceReceipt } from '@ai-devflow/shared'
import type { ContextEngineeringApi, ContextEngineeringTelemetry, ManualCompactInput } from '../electron/context-engineering-state'

type Props = {
  api?: Partial<ContextEngineeringApi> | null
  sessionId?: string | undefined
  target?: ManualCompactInput['target']
}

function receiptLabel(reason: string) {
  if (reason === 'model_summary') return '编码摘要'
  if (reason === 'rolling_summary') return '对话摘要'
  if (reason === 'summary_output_limit') return '摘要截断，改用历史索引'
  return undefined
}

function compactSummary(receipt: CompactionProvenanceReceipt) {
  const { tokensBefore, tokensAfter, collapsedSpansCommitted, compactedToolResults } = receipt
  if (!tokensBefore || tokensAfter >= tokensBefore) return '本次没有可缩短的历史。'
  const saved = ((tokensBefore - tokensAfter) * 100 / tokensBefore).toFixed(1)
  const rebuilt = receipt.collapse?.rebuiltSpans
  const spans = '折叠 ' + collapsedSpansCommitted + ' 段' + (rebuilt ? '，其中按需重建 ' + rebuilt + ' 段' : '')
  return [
    '压缩完成', tokensBefore + ' → ' + tokensAfter + ' tokens', '估算减少 ' + saved + '%',
    ...(collapsedSpansCommitted ? [spans] : []),
    ...(receipt.collapse?.pinnedSourceLines ? ['保留匹配源码 ' + receipt.collapse.pinnedSourceLines + ' 行'] : []),
    ...(compactedToolResults ? [compactedToolResults + ' 条结果改用索引'] : []),
  ].join(' · ')
}

export function ContextEngineeringPanel({ api = window.devflow ?? window.aiDevFlowDesktop, sessionId, target }: Props) {
  const [telemetry, setTelemetry] = useState<ContextEngineeringTelemetry>()
  const [readError, setReadError] = useState(false)
  const [busy, setBusy] = useState<'toggle' | 'compact' | null>(null)
  const [feedback, setFeedback] = useState('')
  const [revision, setRevision] = useState(0)
  const resultView = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (feedback) resultView.current?.scrollIntoView?.({ block: 'nearest' })
  }, [feedback])

  useEffect(() => {
    if (!api?.getContextEngineeringTelemetry || busy) return
    let disposed = false
    let reading = false
    const refresh = async () => {
      if (reading) return
      reading = true
      try {
        const next = await api.getContextEngineeringTelemetry!()
        if (!disposed) { setTelemetry(next); setReadError(false) }
      } catch {
        if (!disposed) setReadError(true)
      } finally { reading = false }
    }
    void refresh()
    const timer = window.setInterval(refresh, 10_000)
    return () => { disposed = true; window.clearInterval(timer) }
  }, [api, revision, busy])

  async function toggle(enabled: boolean) {
    if (!api?.setContextCollapseEnabled || busy) return
    setBusy('toggle')
    setFeedback('')
    try {
      const setting = await api.setContextCollapseEnabled(enabled)
      setTelemetry(current => current && { ...current, ...setting })
    } catch { setFeedback('开关更新失败，请重试。') }
    finally { setBusy(null); setRevision(value => value + 1) }
  }
  async function compact() {
    if (!api?.triggerManualCompact || !sessionId || busy) return
    setBusy('compact')
    setFeedback('')
    try {
      const result = await api.triggerManualCompact({ sessionId, ...(target ? { target } : {}) })
      setFeedback(result.ok ? compactSummary(result.receipt) : result.error || '当前会话无法压缩。')
    } catch { setFeedback('压缩请求失败，请重试。') }
    finally { setBusy(null); setRevision(value => value + 1) }
  }

  if (!api?.getContextEngineeringTelemetry) return <p className="empty-note">当前桌面版本未提供上下文诊断。</p>
  return <section className="context-engineering" aria-label="上下文诊断">
    {readError && <p className="error-note" role="alert">遥测读取失败。 <button type="button" className="ghost-button" onClick={() => setRevision(value => value + 1)}>重新读取</button></p>}
    {!telemetry && !readError && <p role="status">正在读取上下文遥测…</p>}
    {telemetry && <>
      <article className={`agent-evidence-card agent-evidence-card--${telemetry.recentCacheBreaks.length ? 'warn' : 'good'}`}>
        <strong>Prompt Cache 健康状态</strong>
        {telemetry.recentCacheBreaks.length ? <ul>{telemetry.recentCacheBreaks.map((event, i) => {
          const timestamp = new Date(event.timestampMs).toISOString()
          return <li key={`${event.sourceDigest}-${event.timestampMs}-${i}`}>
            <code>{event.cause}</code> · <span>{event.previousCacheReadTokens} → {event.cacheReadTokens}</span> tokens
            <br /><time dateTime={timestamp}>{timestamp}</time>
          </li>
        })}</ul> : <p>热缓存稳定（0 告警）</p>}
      </article>
      <article className="agent-evidence-card">
        <label><input type="checkbox" checked={telemetry.contextCollapseEnabled} disabled={Boolean(busy) || !api.setContextCollapseEnabled}
          onChange={event => void toggle(event.target.checked)} /> Context Collapse 后台预折叠<br /><small>默认关闭 · 在冷缓存、窗口阈值、手动压缩或溢出恢复时提交。开关仅当前进程生效。可按调用 ID 回读脱敏结果。</small></label>
        {busy === 'toggle' && <small role="status">正在更新开关…</small>}
      </article>
      <article className="agent-evidence-card">
        <strong>压缩回执记录</strong>
        <small>历史 token 数是按 UTF-8 字节计算的估算值。实际用量以模型回执为准。</small>
        {sessionId && <small>{target === 'coding' ? '编码会话' : '当前会话'} · <code>{sessionId}</code></small>}
        <button className="ghost-button" type="button" disabled={!sessionId || Boolean(busy) || !api.triggerManualCompact}
          onClick={() => void compact()}>{busy === 'compact' ? '正在压缩…' : '手动 /compact 压缩'}</button>
        {!sessionId && <small>请选择可压缩的原生编码或对话会话。</small>}
        {feedback && <p role="status" className="context-compact-feedback" ref={resultView}>{feedback}</p>}
        {telemetry.recentReceipts.length > 0 && <small>本次启动以来所有会话的回执，最近的在前。</small>}
        {telemetry.recentReceipts.length ? <div className="context-receipts"><table aria-label="压缩回执记录">
          <thead><tr><th>mode</th><th>boundary</th><th>tokensBefore → tokensAfter</th><th>collapsedSpansCommitted</th><th>compactedToolResults</th></tr></thead>
          <tbody>{telemetry.recentReceipts.map((r, i) => <tr key={`${r.createdAt}-${r.sourceDigest}-${i}`}>
            <td title={r.reason}>{receiptLabel(r.reason) ?? r.mode}</td><td>{r.boundary}</td><td>{r.tokensBefore} → {r.tokensAfter}</td><td>{r.collapsedSpansCommitted}{r.collapse?.rebuiltSpans ? <small> · 按需重建 {r.collapse.rebuiltSpans} 段</small> : null}{r.collapse?.pinnedSourceLines ? <small> · 匹配源码 {r.collapse.pinnedSourceLines} 行</small> : null}</td><td>{r.compactedToolResults}</td>
          </tr>)}</tbody>
        </table></div> : <p>暂无压缩回执。</p>}
      </article>
    </>}
    {!telemetry && feedback && <p role="status">{feedback}</p>}
  </section>
}
