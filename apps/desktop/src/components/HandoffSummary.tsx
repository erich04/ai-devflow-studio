import type { AgentReviewResult, Artifact } from '@ai-devflow/shared'

type SummaryProps = {
  isAcceptance: boolean
  finished: boolean
  paired: boolean
  role: string | undefined
  binding: 'active' | 'inactive' | 'unknown'
  cost: string | undefined
  breakdown?: { label: string; costLabel: string; tokenLabel: string }[] | undefined
  memory?: React.ReactNode
  review: AgentReviewResult | undefined
  hasBundle: boolean
  prPackage: Artifact | undefined
  onConnect: () => void
  onMemory?: (() => void) | undefined
}

export function HandoffSummary({
  isAcceptance, finished, paired, role, binding, cost, breakdown, memory, review, hasBundle, prPackage, onConnect, onMemory,
}: SummaryProps) {
  const roleLabel = role === 'owner' ? 'Owner' : role === 'lead' ? 'Lead' : role === 'member' ? 'Member' : '待核实'
  return <section className="handoff-summary" aria-label={isAcceptance ? '验收前核对' : '交付包概览'}>
    <div className="compact-row">
      <strong>{isAcceptance ? (finished ? '验收记录' : '验收前核对') : 'PR 交付包'}</strong>
      <span className="meta">当前角色 · {roleLabel}</span>
    </div>
    {isAcceptance ? <dl>
      <div><dt>验收材料</dt><dd>{hasBundle ? '已整理' : '待整理'}</dd></div>
      <div><dt>AI 审查</dt><dd>{!hasBundle ? '等待材料' : !review ? '未找到适用的审查' :
        review.gateAdvisory.blocksApproval ? '有阻断意见' : '已审查'}</dd></div>
      <div><dt>人工验收</dt><dd>{finished ? '已确认' : 'Lead 或 Owner'}</dd></div>
    </dl> : <>
      <p>{prPackage?.redacted ? prPackage.summary : '先汇总本次改动、验证和审查结果，再提交给团队审批。'}</p>
      {!finished && (!paired
        ? <p>先将本地项目与团队配对。<button className="text-button" type="button" onClick={onConnect}>打开团队连接</button></p>
        : binding !== 'active' && <p>{binding === 'inactive' ? '本机记录的 GitHub 绑定已失效。' : '尚未核实 GitHub 绑定。'}
          请 Owner 在 Web 的「设置 › GitHub 仓库」核对或绑定仓库。</p>)}
    </>}
    <div className="handoff-usage">
      <span>任务费用 · {cost ?? '暂无用量记录'}</span>
      <span>独立答疑单独计费</span>
    </div>
    {isAcceptance && !!breakdown?.length && <details className="stage-usage">
      <summary>分阶段费用</summary>
      <dl>{breakdown.map(line => <div key={line.label}>
        <dt>{line.label}</dt><dd>{line.tokenLabel} tokens · {line.costLabel}</dd>
      </div>)}</dl>
      <p className="meta">只汇总当前任务有用量记录的环节。独立答疑、项目记忆和关联返修另计。</p>
    </details>}
    {isAcceptance && finished && (memory || (onMemory &&
      <button className="text-button" type="button" onClick={onMemory}>查看项目记忆</button>))}
  </section>
}
