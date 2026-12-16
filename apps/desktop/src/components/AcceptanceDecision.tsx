import { useEffect, useState } from 'react'
import {
  acceptanceSignoff, resolveApprovedCriteria, selectAcceptanceEvidence, traceAcceptance,
  type AcceptanceIdentity, type GitHubDeliveryIntent, type TestEvidence,
} from '@ai-devflow/shared'
import { readChecks, resolveLinkSource, reviewDraft, type LinkInput, type ReviewDraft } from '../app/acceptance-links'
import { ReviewDialog } from './ReviewDialog'

type Subject = Parameters<typeof acceptanceSignoff>[0] & {
  tests: readonly TestEvidence[]
  links: LinkInput | undefined
  delivery: GitHubDeliveryIntent | undefined
  authorityKey: string | undefined
  role: string | undefined
}

function version(subject: Subject) {
  const { run, actorId, authorityKey, role, node, artifacts, reviews, delivery, tests } = subject
  return JSON.stringify([run.id, run.projectId, run.version, run.updatedAt, run.pullRequestUrl, run.currentNodeId,
    actorId, authorityKey, role, node.id, node.status, node.artifactIds,
    artifacts.filter(a => a.runId === run.id && node.artifactIds.includes(a.id)),
    reviews.filter(r => r.runId === run.id && r.nodeId === node.id), delivery?.id, delivery?.intentDigest,
    delivery?.status, delivery?.expectedCommitSha, tests.filter(t => t.id === delivery?.testEvidenceId)])
}

async function prepare(subject: Subject) {
  const target = await acceptanceSignoff(subject)
  if (!target) throw Error('stale')
  const { run, artifacts, delivery, tests, links } = subject
  const approval = await resolveApprovedCriteria(run, artifacts)
  const evidence = delivery && selectAcceptanceEvidence(run, tests, delivery)
  const source = approval && evidence && links && await resolveLinkSource({ ...links, approval, evidence })
  const rows = approval ? traceAcceptance(approval, evidence) : []
  const gaps = rows.filter(r => r.result !== 'passed' && r.result !== 'independent')
  const storageKey = source ? 'devflow-checks:' + source.key : undefined
  let personal: ReviewDraft | undefined
  let storageFailed = false
  if (storageKey && source && approval) {
    try {
      const marks = readChecks(source, approval, localStorage.getItem(storageKey))
      personal = reviewDraft(source, approval, marks)
    } catch { storageFailed = true }
  }
  return { ...target, storageKey, storageFailed, personal, approval, evidence, gaps, rows }
}

function describeItems(items: { id: string }[]) {
  return items.slice(0, 5).map(item => item.id).join('、') + (items.length > 5 ? ' 等 ' + items.length + ' 条' : '')
}

export function AcceptanceDecision({ current, disabled, onCancel, onApprove, onRepair }: {
  current: Subject
  disabled: boolean
  onCancel(): void
  onApprove(identity: AcceptanceIdentity): void
  onRepair?: ((draft: ReviewDraft) => void) | undefined
}) {
  const [snapshot] = useState(current)
  const [ready, setReady] = useState<Awaited<ReturnType<typeof prepare>>>()
  const [unavailable, setUnavailable] = useState(false)
  const changed = disabled || unavailable || version(snapshot) !== version(current)
  useEffect(() => {
    let active = true
    void prepare(snapshot).then(data => { if (active) setReady(data) }).catch(() => { if (active) setUnavailable(true) })
    return () => { active = false }
  }, [snapshot])
  useEffect(() => {
    if (!ready?.storageKey) return
    const change = (event: StorageEvent) => {
      if (!event.key || event.key === ready.storageKey) setUnavailable(true)
    }
    window.addEventListener('storage', change)
    return () => window.removeEventListener('storage', change)
  }, [ready?.storageKey])
  const draft = ready?.personal?.items.length ? ready.personal : undefined
  return <ReviewDialog title="确认业务验收" onCancel={onCancel}
    confirmLabel={changed ? undefined : draft ? '仍确认验收' : '确认验收'}
    disabled={changed || !ready}
    onConfirm={() => { if (!changed && ready) onApprove(ready.identity) }}
    secondary={!changed && draft && onRepair && <button type="button" className="ghost-button"
      onClick={() => onRepair(draft)}>先去返修</button>}>
    {changed ? <p role="alert">无法确认这仍是你查看的版本。请返回核对材料和最新审查，必要时重新审查。</p>
      : !ready ? <p role="status">正在核对材料和审查记录…</p> : <>
        <strong>{snapshot.run.title} · 任务 v{snapshot.run.version}</strong>
        <p>确认后任务完成。不会合并或发布代码，也不调用模型。</p>
        <div className="workflow-confirm-text">
          <p>{ready.approval ? '已批准需求 v' + ready.approval.revision : '请对照原需求核对'}
            {ready.evidence?.sourceCommitSha && ' · 交付提交 ' + ready.evidence.sourceCommitSha.slice(0, 12)}</p>
          <p>AI 已审查当前材料 · 无阻断项{ready.review.missingEvidence.length > 0 &&
            ' · 提出 ' + ready.review.missingEvidence.length + ' 条意见'}</p>
          <p>{!ready.evidence || !ready.rows.length ? '无法逐项核对交付测试，请先对照验收材料。'
            : ready.gaps.length ? '自动验证未覆盖或未通过 · ' + describeItems(ready.gaps) : '全部标准都有通过记录。'}</p>
        </div>
        {ready.review.summary && <details><summary>查看审查摘要</summary><p>{ready.review.summary}</p></details>}
        {draft && <p className="task-status-reminder" role="alert">你已将 {describeItems(draft.items)} 标为需返修。确认验收不会自动处理这些问题。</p>}
        {ready.storageFailed && <p role="alert">无法读取本机标记，请先核对个人检查结果。</p>}
      </>}
  </ReviewDialog>
}
