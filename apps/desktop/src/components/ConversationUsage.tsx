import { useEffect, useState } from 'react'
import type { ConversationCost } from '../../electron/conversation-cost'
import { Gauge } from 'lucide-react'
import type { WorkbenchConversation, WorkbenchConversationApi } from '../../electron/workbench-conversation-contract'
import { DetailPopover } from './DetailPopover'

export function summarizeConversationUsage(session: WorkbenchConversation) {
  const usages = session.messages.flatMap((message) =>
    message.usage &&
    [message.usage.totalTokens, message.usage.inputTokens, message.usage.outputTokens].some((value) => value != null)
      ? [message.usage]
      : [],
  )
  const unreported = session.messages.filter(
    (message) =>
      message.role === 'notice' &&
      message.provider &&
      (!message.usage ||
        [message.usage.totalTokens, message.usage.inputTokens, message.usage.outputTokens].every(
          (value) => value == null,
        )) &&
      message.reasoning?.status !== 'streaming',
  ).length
  const incomplete = usages.some(
    (usage) => usage.totalTokens == null && (usage.inputTokens == null || usage.outputTokens == null),
  )
  const total = usages.reduce(
    (sum, usage) => sum + (usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)),
    0,
  )
  const sum = (field: 'inputTokens' | 'outputTokens') =>
    usages.some((usage) => usage[field] != null)
      ? usages.reduce((value, usage) => value + (usage[field] ?? 0), 0)
      : undefined
  return {
    total,
    input: sum('inputTokens'),
    output: sum('outputTokens'),
    partial: unreported > 0 || incomplete,
    status: usages.length
      ? unreported > 0 || incomplete
        ? '部分调用未返回完整用量'
        : '已返回累计用量'
      : unreported
        ? '模型未返回用量'
        : '暂无用量记录',
    reported: usages.length,
    inputComplete: usages.every((usage) => usage.inputTokens != null) && !unreported,
    outputComplete: usages.every((usage) => usage.outputTokens != null) && !unreported,
  }
}

function dollars(amount: number) {
  if (amount > 0 && amount < 0.000001) return '<$0.000001'
  return '$' + amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 })
}

function useConversationCost(session: WorkbenchConversation, load: WorkbenchConversationApi | undefined) {
  const [reading, setReading] = useState<{ key: string; cost: ConversationCost | null }>()
  const [refresh, setRefresh] = useState(0)
  const { id: conversationId, localProjectId: projectId } = session
  const notices = session.messages.filter((item) => item.role === 'notice' && item.provider)
  const linked = notices.some((item) => item.usage?.budgetAttemptIds?.length)
  // Draft keystrokes and streamed text cannot alter settlement, so do not re-fetch on them.
  const key = JSON.stringify([
    projectId,
    conversationId,
    session.status,
    refresh,
    notices.map((item) => [item.id, item.usage?.budgetAttemptIds, item.usage?.missingUsageCount]),
  ])
  const ready = linked && !!load && session.status !== 'running'
  useEffect(() => {
    if (!ready || !load) return
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const update = async (allowRetry: boolean) => {
      try {
        const result = await load({ type: 'conversation_cost', projectId, conversationId })
        if (!active) return
        const cost = result.cost ?? null
        setReading({ key, cost })
        // The host shares a five-second ledger cache. Retry pending calls only once.
        if (allowRetry && cost?.pending) timer = setTimeout(() => void update(false), 5500)
      } catch {
        if (active) setReading({ key, cost: null })
      }
    }
    void update(true)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [ready, projectId, conversationId, load, key])
  const cost = ready && reading?.key === key ? reading.cost : undefined
  const label =
    cost?.confirmedUsd != null
      ? cost.pending || cost.unlinked
        ? '已确认 ' + dollars(cost.confirmedUsd) + ' · 待确认'
        : '费用 ' + dollars(cost.confirmedUsd)
      : cost?.pending
        ? '费用待确认'
        : linked && load && cost === undefined
          ? '费用核对中'
          : '费用未知'
  return { label, cost, canRefresh: ready, refresh: () => setRefresh((i) => i + 1) }
}

export function ConversationUsage({
  session,
  load,
}: {
  session: WorkbenchConversation
  load?: WorkbenchConversationApi | undefined
}) {
  const settlement = useConversationCost(session, load)
  const usage = summarizeConversationUsage(session)
  const short =
    usage.total >= 1_000_000
      ? `${(usage.total / 1_000_000).toFixed(1)}m`
      : usage.total >= 1000
        ? `${(usage.total / 1000).toFixed(1)}k`
        : String(usage.total)
  return (
    <DetailPopover
      className="conversation-usage-button"
      title={`当前会话用量 · ${usage.status}`}
      triggerLabel={`当前会话用量 · ${usage.status} · 用量 ${usage.reported ? short : '—'} · ${settlement.label}`}
      label={
        <>
          <Gauge size={16} />
          <span className="usage-label">
            用量 {usage.reported ? short : '—'}
            <span className="usage-charge"> · {settlement.label}</span>
          </span>
          {usage.partial && <small>{usage.reported ? '部分' : '未返回'}</small>}
        </>
      }
    >
      <p>当前会话累计的模型用量；不代表上下文窗口占用。答疑的费用不计入本任务。</p>
      <dl className="detail-values">
        <dt>会话费用</dt>
        <dd>{settlement.label}</dd>
        <dt>累计 Token</dt>
        <dd>{usage.reported ? usage.total.toLocaleString() : '未提供'}</dd>
        <dt>输入 Token</dt>
        <dd>
          {usage.input?.toLocaleString() ?? '未提供'}
          {usage.input != null && !usage.inputComplete ? '（部分）' : ''}
        </dd>
        <dt>输出 Token</dt>
        <dd>
          {usage.output?.toLocaleString() ?? '未提供'}
          {usage.output != null && !usage.outputComplete ? '（部分）' : ''}
        </dd>
      </dl>
      {settlement.cost && (
        <p>
          团队账单已确认 {settlement.cost.confirmed} 笔，{settlement.cost.pending} 笔待确认，{settlement.cost.unlinked}{' '}
          次调用未关联。小计只含已确认费用。
        </p>
      )}
      {settlement.canRefresh && (
        <button type="button" className="ghost-button" onClick={settlement.refresh}>
          刷新费用
        </button>
      )}
      <p>
        {usage.status}。{usage.partial ? '数字仅包含实际返回的数据，缺失部分未估算。' : ''}
      </p>
    </DetailPopover>
  )
}
