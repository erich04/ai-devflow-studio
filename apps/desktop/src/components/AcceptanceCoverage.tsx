import { useEffect, useMemo, useRef, useState } from 'react'
import {
  resolveApprovedCriteria, selectAcceptanceEvidence, traceAcceptance,
  type AcceptanceBuild, type ApprovedCriteria, type Artifact, type GitHubDeliveryIntent, type TestEvidence, type WorkflowRun,
} from '@ai-devflow/shared'
import type { TestEvidenceFreshnessMap } from '../app/test-evidence-freshness'
import { AcceptanceBriefEditor } from './AcceptanceBriefEditor'
import './acceptance-coverage.css'

type Props = {
  run: WorkflowRun
  artifacts: readonly Artifact[]
  tests: readonly TestEvidence[]
  freshness: TestEvidenceFreshnessMap
  refresh?: (() => void) | undefined
  build: AcceptanceBuild | undefined
  delivery: GitHubDeliveryIntent | undefined
}

export function AcceptanceCoverage({ run, artifacts, tests, freshness, delivery, build, refresh }: Props) {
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
  if (!source || !checked?.approval) return <p className="meta">没有可核对的已批准验收标准，请人工核对需求与用例。</p>
  const evidence = selectAcceptanceEvidence(run, tests, delivery, build)
  return <AcceptanceSummary refresh={refresh} approval={checked.approval} evidence={evidence} freshness={freshness}
    published={!!run.pullRequestUrl || delivery?.status === 'completed'} />
}

const before = { matched: '符合', mismatch: '不符', not_run: '未完成' }
const after = { passed: '通过', failed: '未通过', not_run: '未完成' }
const labels = {
  manual: '待人工核对', ambiguous: '文字重复，需核对', baseline_mismatch: '基线不符',
  incomplete: '未完整通过', failed: '用例未通过', passed: '用例通过',
  independent: '独立检查通过', partial: '部分需人工核对',
}

export function AcceptanceSummary({ approval, evidence, freshness, refresh, published = false }: {
  refresh?: (() => void) | undefined
  approval: ApprovedCriteria
  evidence?: TestEvidence | undefined
  freshness: TestEvidenceFreshnessMap
  published?: boolean
}) {
  const rows = traceAcceptance(approval, evidence)
  const state = evidence && freshness[evidence.id]
  const applies = published ? !!evidence : state === 'current' && /^[0-9a-f]{64}$/u.test(evidence?.sourceTree?.digest ?? '')
  const passed = applies ? rows.filter(row => row.result === 'passed' || row.result === 'independent').length : 0
  const unknown = state === 'stale' ? '源码已变，需复测' : '适用性待核实'
  return <details className="acceptance-coverage" data-testid="acceptance-coverage" onToggle={event => {
    if (event.target === event.currentTarget && event.currentTarget.open && evidence && !published) refresh?.()
  }}>
    <summary>验收标准与用例 <span className="pill soft">{passed}/{rows.length} 条有用例通过</span></summary>
    <div className="acceptance-body">
      <p className="meta">已批准需求 v{approval.revision} · <code title={approval.revisionDigest}>{approval.revisionDigest.slice(0, 12)}</code>
        {evidence ? <> · {published ? '交付提交 ' + evidence.sourceCommitSha?.slice(0, 12) : '最近一次测试'} · <code>{evidence.id}</code></>
          : published ? ' · 无法核对交付测试' : ' · 暂无可关联的测试'}</p>
      <ol>
        {rows.map(row => {
          const passedCheck = row.result === 'passed' || row.result === 'independent'
          const good = passedCheck && applies
          const bad = row.result === 'failed' || row.result === 'baseline_mismatch'
          return <li key={row.id}>
            <div className="criterion-heading">
              <code>{row.id}</code>
              <p>{row.text}</p>
              <span className={'pill ' + (good ? 'good' : bad ? 'bad' : row.result === 'manual' ? 'soft' : 'warn')}>
                {passedCheck && !good ? unknown : labels[row.result]}
              </span>
            </div>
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
      {!published && <AcceptanceBriefEditor key={JSON.stringify([approval.runId, approval.artifactId, approval.revisionDigest])} approval={approval} />}
    </div>
  </details>
}
