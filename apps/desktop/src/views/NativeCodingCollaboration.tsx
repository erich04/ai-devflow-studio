import type { CodingChildRole, CodingChildView, CodingPeerReview } from '@ai-devflow/shared'

const roles: Record<CodingChildRole, string> = {
  planner: '任务规划',
  explorer: '仓库调查',
  developer: '代码实现',
  test_author: '公开测试',
  verifier: '验收核对',
  memory_curator: '经验提议',
  reviewer: '独立审查',
}
const outcomes = { accepted: '已采纳', overridden: '人工保留修改', returned: '已退回修改' }
const verdicts = {
  pending: '正在审查',
  ready: '未发现阻塞问题',
  changes_requested: '建议修改',
  inconclusive: '证据不足',
  unavailable: '未能完成',
}

export function IndependentReview({ review }: { review: CodingPeerReview }) {
  return (
    <section className="native-peer-review" aria-label="独立审查结论" data-verdict={review.verdict}>
      <h4>独立审查 · {verdicts[review.verdict]}</h4>
      <p role={review.verdict === 'pending' ? 'status' : undefined}>{review.summary}</p>
      {review.sources.length > 0 && (
        <p>
          引用文件 <code>{review.sources.join('、')}</code>
        </p>
      )}
      <small>
        仅对应修订 <code>{review.revisionDigest.slice(0, 12)}</code>。仍需人工核对和既定验收。
      </small>
      {review.decision && (
        <p>
          {outcomes[review.decision]}
          {review.reason && ' · ' + review.reason}
        </p>
      )}
    </section>
  )
}
export function DelegateSummary({ child }: { child: CodingChildView }) {
  const price = child.costUsd == null ? '费用待确认' : '$' + child.costUsd.toFixed(5)
  const status = child.stale
    ? '版本已变，结果已排除'
    : child.mergedChangeSetId
      ? '已合并'
      : child.state === 'included'
        ? '已收取'
        : child.state === 'excluded'
          ? '已排除'
          : child.status === 'review'
            ? '已返回'
            : child.status === 'running'
              ? '执行中'
              : child.status
  const name = child.role ? roles[child.role] : '子任务'
  return (
    <summary>
      {name}
      {name !== child.title && ' · ' + child.title} · {status}
      {child.attempts !== undefined && (
        <small>
          {' '}
          · {child.attempts} 次请求 · {price}
        </small>
      )}
    </summary>
  )
}
export function DelegateDetails({ child }: { child: CodingChildView }) {
  if (!child.role) return null
  return (
    <div className="native-child-facts">
      <p>
        输入 {child.inputTokens ?? '未知'}，输出 {child.outputTokens ?? '未知'} tokens。子任务上限{' '}
        {child.maxTokens ?? '未知'} tokens，{child.maxCostUsd === undefined ? '金额未设置' : '$' + child.maxCostUsd}
        。计入本次任务总额。
      </p>
      {child.stale && <strong>文件已变更，旧结论只供追溯。</strong>}
      {child.sourceDigest && (
        <p>
          起始文件版本 <code>{child.sourceDigest.slice(0, 12)}</code>
        </p>
      )}
      {child.reviewRevision && (
        <p>
          审查修订 <code>{child.reviewRevision.slice(0, 12)}</code>
          {child.reviewDecision && ' · ' + outcomes[child.reviewDecision.decision]}
        </p>
      )}
      {child.reviewDecision?.reason && <p>人工依据 · {child.reviewDecision.reason}</p>}
      {child.findings && (
        <>
          <p>{child.findings.summary}</p>
          {child.findings.sources.length > 0 && (
            <p>
              引用文件 <code>{child.findings.sources.join('、')}</code>
            </p>
          )}
        </>
      )}
      {child.role === 'memory_curator' && <p>经验仅供确认，尚未写入项目记忆。</p>}
    </div>
  )
}
