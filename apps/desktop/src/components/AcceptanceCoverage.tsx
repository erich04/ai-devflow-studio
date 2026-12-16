import { useEffect, useMemo, useRef, useState } from 'react'
import {
  resolveApprovedCriteria, selectAcceptanceEvidence, traceAcceptance,
  type AcceptanceBuild, type ApprovedCriteria, type Artifact, type GitHubDeliveryIntent, type TestEvidence, type WorkflowRun,
} from '@ai-devflow/shared'
import type { TestEvidenceFreshnessMap } from '../app/test-evidence-freshness'
import { AcceptanceBriefEditor } from './AcceptanceBriefEditor'
import type { DiscussionMaterial } from '../app/discussion-reference'
import { useAcceptanceChecks } from './AcceptanceChecks'
import type { LinkInput, ReviewDraft } from '../app/acceptance-links'
import { useCaseDrafts } from './CaseDrafts'
import './acceptance-coverage.css'

type ReviewProps = {
  links?: LinkInput | undefined
  onRepair?: ((draft: ReviewDraft) => void) | undefined
}
type Props = ReviewProps & {
  onDiscuss?: ((material: DiscussionMaterial) => void) | undefined
  run: WorkflowRun
  artifacts: readonly Artifact[]
  tests: readonly TestEvidence[]
  freshness: TestEvidenceFreshnessMap
  refresh?: (() => void) | undefined
  build: AcceptanceBuild | undefined
  onOpenEvidence?: ((nodeId: string) => void) | undefined
  delivery: GitHubDeliveryIntent | undefined
}

export function AcceptanceCoverage({ run, artifacts, tests, freshness, delivery, build, refresh, onOpenEvidence, onDiscuss, links, onRepair }: Props) {
  // Only the approved subject and the identities used to trace tests matter.
  // Background changes to progress text or an unlinked draft must not reset
  // the editor. A different or unverifiable Gate immediately hides the form.
  const source = useMemo(() => {
    const gates = run.nodes.filter(n => n.stage === 'clarify' && n.kind === 'gate')
    if (!gates.some(n => n.status === 'success')) return undefined
    const gate = gates[0]!
    const linked = artifacts.filter(a => a.runId === run.id && a.kind === 'clarification' && gate.artifactIds.includes(a.id))
    const subject = linked[0]
    if (gates.length !== 1 || linked.length !== 1 || !subject?.clarificationRevision) return null
    return JSON.stringify([
      run.id, run.projectId, gate.id,
      run.nodes.filter(n => n.stage === 'clarify' && n.kind === 'agent').map(n => n.id),
      run.nodes.filter(n => n.stage === 'test' || n.stage === 'build').map(n => n.id),
      artifacts.filter(a => a.runId === run.id && a.kind === 'raw_request').map(a => a.id),
      subject.id, subject.nodeId, subject.title, subject.summary, !!subject.content.trim(), subject.clarificationRevision,
    ])
  }, [run, artifacts])
  const [checked, setChecked] = useState<{ source: string; approval: ApprovedCriteria | null }>()
  const pending = useRef<{ source:string; result:Promise<ApprovedCriteria | null> } | undefined>(undefined)
  useEffect(() => {
    if (!source || checked?.source === source) {
      pending.current = undefined
      return
    }
    let cancelled = false
    if (pending.current?.source !== source) pending.current = { source, result:resolveApprovedCriteria(run, artifacts) }
    void pending.current.result.then(approval => {
      if (!cancelled) setChecked({ source, approval })
    })
    return () => { cancelled = true }
  }, [run, artifacts, source, checked])
  if (source === undefined || (source !== null && checked?.source !== source)) return null
  if (!source || !checked?.approval) return <p tabIndex={-1} className="meta">没有可核对的已批准验收标准，请人工核对需求与用例。</p>
  const evidence = selectAcceptanceEvidence(run, tests, delivery, build)
  return <AcceptanceSummary onDiscuss={onDiscuss} refresh={refresh} onOpenEvidence={onOpenEvidence} approval={checked.approval} evidence={evidence} freshness={freshness}
    links={links} onRepair={onRepair}
    published={!!run.pullRequestUrl || delivery?.status === 'completed'} />
}

const before = { matched: '符合', mismatch: '不符', not_run: '未完成' }
const after = { passed: '通过', failed: '未通过', not_run: '未完成' }
const labels = {
  manual: '待人工核对', ambiguous: '文字重复，需核对', baseline_mismatch: '基线不符',
  incomplete: '未完整通过', failed: '用例未通过', passed: '用例通过',
  independent: '独立检查通过', partial: '部分需人工核对',
}

type SummaryProps = ReviewProps & {
  onDiscuss?: Props['onDiscuss']
  refresh?: (() => void) | undefined
  approval: ApprovedCriteria
  evidence?: TestEvidence | undefined
  freshness: TestEvidenceFreshnessMap
  published?: boolean
  onOpenEvidence?: Props['onOpenEvidence']
}

export function AcceptanceSummary(props: SummaryProps) {
  const { approval } = props
  return <SummaryBody key={JSON.stringify([approval.runId, approval.artifactId, approval.revisionDigest])} {...props} />
}

function SummaryBody({ approval, evidence, freshness, refresh, published = false, onOpenEvidence, onDiscuss, links, onRepair }: SummaryProps) {
  const cases = useCaseDrafts(approval, onDiscuss)
  const rows = traceAcceptance(approval, evidence)
  const personal = useAcceptanceChecks(published ? links : undefined, approval, evidence,
    rows.map(row => ({ id: row.id, text: row.text, result: row.result === 'manual' ? '无对应用例' : labels[row.result] })), onRepair)
  const state = evidence && freshness[evidence.id]
  const applies = published ? !!evidence : state === 'current' && /^[0-9a-f]{64}$/u.test(evidence?.sourceTree?.digest ?? '')
  const [onlyGaps, setOnlyGaps] = useState(false)
  const gaps = rows.filter(row => !applies || (row.result !== 'passed' && row.result !== 'independent'))
  const passed = rows.length - gaps.length
  const failedRun = evidence && evidence.status !== 'passed'
  const attention = rows.filter(row => gaps.includes(row) || personal?.needsRepair(row.id))
  const canFilter = attention.length > 0 && attention.length < rows.length
  const filtered = onlyGaps && canFilter
  const unknown = state === 'stale' ? '源码已变，需复测' : '适用性待核实'
  return <details open={published} className="acceptance-coverage" data-testid="acceptance-coverage" onToggle={event => {
    if (event.target === event.currentTarget && event.currentTarget.open && evidence && !published) refresh?.()
  }}>
    <summary>验收标准与用例 <span className="pill soft">{failedRun ? '整轮未通过' : passed + '/' + rows.length + ' 条有用例通过'}</span></summary>
    <div className="acceptance-body">
      <p className="meta">已批准需求 v{approval.revision} · <code title={approval.revisionDigest}>{approval.revisionDigest.slice(0, 12)}</code>
        {evidence ? <> · {published ? '交付提交 ' + evidence.sourceCommitSha?.slice(0, 12) : '最近一次测试'} · <code>{evidence.id}</code></>
          : published ? ' · 无法核对交付测试' : ' · 暂无可关联的测试'}</p>
      {failedRun && <p className="meta">即使部分用例已通过，本轮结果还不能作为验收通过的依据。请检查失败项并重新测试。</p>}
      <div className="acceptance-controls acceptance-filter">
        <strong>{!gaps.length ? '全部标准都有通过记录' : personal?.hasVerdicts
          ? `自动验证仍有 ${gaps.length} 条未覆盖或未通过` : `还有 ${gaps.length} 条需人工核对`}</strong>
        {canFilter && <button type="button" className="text-button"
          onClick={() => setOnlyGaps(!filtered)}>{filtered ? '显示全部标准' : '只看需核对项'}</button>}
        {evidence && onOpenEvidence && <button type="button" className="text-button"
          onClick={() => onOpenEvidence(evidence.nodeId)}>查看测试步骤</button>}
      </div>
      {personal?.toolbar}
      {personal?.editor}
      <ol>
        {(filtered ? attention : rows).map(row => {
          const passedCheck = row.result === 'passed' || row.result === 'independent'
          const result = personal && row.result === 'manual' ? '无对应用例' : labels[row.result]
          const good = passedCheck && applies
          const bad = row.result === 'failed' || row.result === 'baseline_mismatch'
          return <li key={row.id}>
            <div className="criterion-heading">
              <code>{row.id}</code>
              <p>{row.text}</p>
              <span className={'pill ' + (good ? 'good' : bad ? 'bad' : row.result === 'manual' ? 'soft' : 'warn')}>
                {passedCheck && !good ? unknown : result}
              </span>
            </div>
            {personal?.row({ id: row.id, text: row.text, result })}
            <button type="button" className="text-button add-case" aria-label={'为 ' + row.id + ' 起草用例'}
              onClick={() => cases.start(row.id)}>起草用例</button>
            {row.result === 'manual' && <p className="meta">没有唯一对应的自动验证，请对照交付内容核对这一条。</p>}
            {row.result === 'ambiguous' && <p className="meta">有多条标准的文字相同，无法确定用例归属。</p>}
            {row.result === 'partial' && <p className="meta">独立检查只覆盖部分要求，请核对仅作背景的内容。</p>}
            {row.cases.map(test => <p key={test.id} className="meta">
              <code>{test.id}</code> · {test.kind === 'change' ? '变更' : '回归'} · 基线{before[test.baseline]} · 新版本{after[test.candidate]}
            </p>)}
            {row.independent && <p className="meta">
              V3 · {row.independent.framework === 'vitest' ? 'Vitest' : 'Node'} 独立检查 {row.independent.checks.join('、')} 通过
              {row.independent.contextOnly > 0 && <> · {row.independent.contextOnly} 段仅作背景</>}
              {' · 计划 '}<code title={row.independent.planDigest}>{row.independent.planDigest.slice(0, 12)}</code>
            </p>}
          </li>
        })}
      </ol>
      <p className="meta">只关联去除首尾空白后完全相同且唯一的标准。用例结果来自执行当时，是否覆盖完整需求仍需人工判断。</p>
      {cases.panel}
      {!published && <AcceptanceBriefEditor key={JSON.stringify([approval.runId, approval.artifactId, approval.revisionDigest])} approval={approval} />}
    </div>
  </details>
}
