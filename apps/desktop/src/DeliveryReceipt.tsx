import { useEffect, useRef, useState } from 'react'
import type { GitHubDeliveryIntent, TeamMember } from '@ai-devflow/shared'
import type { DeliveryReceipt, DeliveryReceiptKey } from '../electron/delivery-receipt'
import { formatLocalTime } from './app/desktop-view-model'
import { getDesktopApi } from './desktop-api'

export type DeliveryTeam = {
  authorityKey: string
  localProjectId: string
  binding: 'active' | 'inactive' | 'unknown'
  members?: TeamMember[] | undefined
}

function useReceipt(team?: DeliveryTeam, intent?: GitHubDeliveryIntent) {
  const read = typeof window === 'undefined' ? undefined : getDesktopApi()?.readDeliveryReceipt
  const [attempt, retry] = useState(0)
  const flight = useRef<{ key: string; promise: Promise<DeliveryReceipt> } | undefined>(undefined)
  const [answer, setAnswer] = useState<{ key: string; value: DeliveryReceipt }>()
  const input = !team || !read || (!intent && team.binding === 'active') ? undefined : JSON.stringify({
    localProjectId: team.localProjectId,
    ...(intent ? { intentId: intent.id, runId: intent.runId, updatedAt: intent.updatedAt, intentDigest: intent.intentDigest } : {}),
  } satisfies DeliveryReceiptKey)
  const key = JSON.stringify([team?.authorityKey, input, attempt])
  useEffect(() => {
    if (!input || !read) { flight.current = undefined; setAnswer(undefined); return }
    let active = true
    // React may reconnect the effect before the first GET returns. Share
    // only that in-flight read, never a receipt from a previous authority.
    if (flight.current?.key !== key) {
      flight.current = { key, promise: read(JSON.parse(input)).catch(() => ({ state: 'unavailable' })) }
    }
    void flight.current.promise.then(value => {
      if (!active) return
      flight.current = undefined
      setAnswer({ key, value })
    })
    return () => { active = false }
  }, [read, input, key])
  return { enabled: !!input, refresh: () => retry(n => n + 1), result: answer?.key === key ? answer.value : undefined }
}

function useDeadline(value: DeliveryReceipt | undefined) {
  const expires = value?.state === 'matched' && value.status === 'approval_required' ? Date.parse(value.expiresAt) : NaN
  const [now, setNow] = useState(Date.now)
  const warning = 5 * 60_000
  useEffect(() => {
    if (!Number.isFinite(expires)) return
    let timer: number
    function check() {
      window.clearTimeout(timer)
      const stamp = Date.now()
      setNow(stamp)
      const left = expires - stamp
      if (left > 0) timer = window.setTimeout(check, Math.min(left > warning ? left - warning : left, 2_147_483_647))
    }
    check()
    document.addEventListener('visibilitychange', check)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', check)
    }
  }, [expires, warning])
  return expires <= now ? 'expired' : expires - now <= warning ? 'soon' : 'normal'
}

export function useDeliveryReview(team?: DeliveryTeam, intent?: GitHubDeliveryIntent, linkInHeader = false) {
  const { enabled, result, refresh } = useReceipt(team, intent)
  const deadline = useDeadline(result)
  if (!enabled) return {}
  if (!intent) return result?.state === 'settings' ? {
    panel: <a href={result.url} target="_blank" rel="noopener noreferrer">打开 Web 仓库设置</a>,
  } : {}

  const receipt = result?.state === 'matched' ? result : undefined
  const approval = receipt?.approval
  const reviewers = team?.members?.filter(member => member.id === approval?.userId)
  const actor = (reviewers?.length === 1 && reviewers[0]?.name) || approval?.userId
  const changed = receipt && receipt.status !== intent.status
  const notice = changed ? 'Web 状态已更新，请核对最新审批记录，等待本机同步。'
    : deadline === 'expired' ? '已超过审批截止时间。请刷新核对 Web 状态，再处理过期申请。'
    : receipt?.status === 'approval_required' ? '等待 Lead 或 Owner 在 Web 核对这次提交。修订不会延长审批期限。'
    : undefined
  const title = changed ? (receipt.status === 'approved' ? 'Web 已批准' : 'Web 状态已更新')
    : deadline === 'expired' ? '审批时间已到' : undefined
  const link = receipt?.url && <a href={receipt.url} className={linkInHeader ? 'primary-button delivery-web-link' : undefined}
    target="_blank" rel="noopener noreferrer">打开 Web 审批</a>
  const panel = <div className="delivery-authority">
    {!result ? <span role="status">正在核对 Web 审批记录…</span>
      : !receipt ? <span>暂时无法核实这次申请，请到 Web 控制台核对。</span>
      : <>
        <span>Web 申请 v{receipt.revision}</span>
        {approval && <span>审批人 · {actor}（{approval.role === 'lead' ? 'Lead' : 'Owner'}） · <time dateTime={approval.at}>{formatLocalTime(approval.at)}</time></span>}
        {receipt.status === 'approval_required' && <span>审批截止 <time dateTime={receipt.expiresAt}>{formatLocalTime(receipt.expiresAt)}</time></span>}
        {deadline === 'soon' && <strong role="status">即将到期，剩余不超过 5 分钟</strong>}
        {!linkInHeader && link}
      </>}
    {result && <button className="text-button" type="button" onClick={refresh}>刷新审批记录</button>}
  </div>
  return {
    title, notice, panel, expired: deadline === 'expired', headerLink: linkInHeader && link,
    receiptKey: JSON.stringify([receipt?.revision, receipt?.status, receipt?.approval?.at, deadline === 'expired']),
  }
}
