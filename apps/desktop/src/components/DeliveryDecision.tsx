import type { GitHubDeliveryIntent } from '@ai-devflow/shared'
import { ReviewDialog } from './ReviewDialog'

export type DeliveryDecision = {
  action: 'stopGitHubDelivery' | 'reviseGitHubDelivery'
  key: string
  intent: GitHubDeliveryIntent
}

export function DeliveryDecisionDialog({ pending, stale, cancel, confirm }: {
  pending: DeliveryDecision
  stale: boolean
  cancel(): void
  confirm(): void
}) {
  const { intent } = pending
  const stop = pending.action === 'stopGitHubDelivery'
  return <ReviewDialog title={stop ? '停止本机交付' : '核对交付修订'}
    confirmLabel={stop ? '确认停止本机交付' : '确认更新申请'} disabled={stale}
    onCancel={cancel} onConfirm={() => { if (!stale) confirm() }}>
    <strong>{intent.repository} · 第 {intent.deliveryAttempt} 次交付</strong>
    <p>{intent.headBranch} → {intent.baseBranch} · <code title={intent.expectedCommitSha}>{intent.expectedCommitSha.slice(0, 8)}</code></p>
    {stop ? <p>本机将停止自动处理，之后需要手动核对并恢复。此操作不会撤回 Web 申请，也不会删除已发布的分支或草稿。</p>
      : <p>按当前交付包更新申请会使旧审批失效。团队需在 Web 重新核对，原截止时间不会延长。</p>}
    {stale && <p role="alert">交付或审批状态发生变化，或操作已不可用。请返回并重新核对。</p>}
  </ReviewDialog>
}
