import { useRef, useState } from 'react'
import type { TestReportView } from '../../app/build-test/reports'
import { ReviewDialog } from '../ReviewDialog'
import { useDecisionPage } from '../gate-page/DecisionPageContext'
import './test-failure-triage.css'

/** Only point to existing decisions. A diagnosis must never start a run,
 * change a test, or authorize an edit, even when a repair is pending. */
export function TestFailureTriage({ report, hasCases, onBuild, onRepair }: {
  report: TestReportView
  hasCases: boolean
  onBuild(): void
  onRepair?: ((evidenceId: string) => void) | undefined
}) {
  const scope = useDecisionPage()
  const { bar } = scope.view
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const repair = bar.row === 'T5'
  if (report.report.evidence.status === 'passed' || (!repair && bar.row !== 'T7')) return null
  const retry = bar.buttons.find(button => button.id === 'refix')
  const independent = !repair && !retry && ['failed', 'timed_out'].includes(report.report.evidence.status) && onRepair
  const excerpt = report.keyLines.slice(0, 6).map(line => line.text).join('\n').slice(0, 850)
  const inspect = (selector: string) => {
    const root = trigger.current?.closest('.inspector--gate-page')
    const target = root?.querySelector<HTMLElement>(selector)
    if (!target) return
    setOpen(false)
    requestAnimationFrame(() => {
      if (!target.isConnected) return
      if (target instanceof HTMLDetailsElement) target.open = true
      const focus = target.querySelector('summary') ?? target
      focus.focus({ preventScroll: true })
      focus.scrollIntoView({ block: 'start', inline: 'nearest' })
    })
  }
  return <div className="failure-triage">
    <span>{report.report.label} · {report.result}</span>
    <button ref={trigger} type="button" className="ghost-button" onClick={() => setOpen(true)}>分析这次失败</button>
    {independent && <button type="button" className="ghost-button"
      onClick={() => independent(report.report.evidence.id)}>发起返修</button>}
    {open && <ReviewDialog title="分析这次失败" onCancel={() => setOpen(false)} onConfirm={() => setOpen(false)}>
      <strong>{report.title}</strong>
      {excerpt && <pre className="workflow-confirm-text" data-raw-material>{excerpt}</pre>}
      <p className="meta">选择要核对的内容。这一步不会执行修复、重跑测试或调用模型。</p>
      <div className="failure-routes">
        <div>
          <section><strong>代码行为和预期不符</strong>
            <p>{repair ? '已有修复待检查。可以逐行批注，再决定是否批准。'
              : retry ? '核对重新修复的费用和范围，再决定是否开始。' : independent ? '对照开发记录。确定需要改代码时，可返回报告发起独立返修。' : '先对照开发记录，核实改动是否覆盖这个场景。'}</p>
            {retry?.disabledReason && <p>{retry.disabledReason}</p>}
          </section>
          {repair ? <button type="button" className="ghost-button" onClick={() => inspect('.change-file')}>查看修复改动</button>
            : retry ? <button type="button" className="ghost-button" disabled={!retry.enabled}
              onClick={() => inspect('[data-decision-action="refix"]')}>定位重新修复</button>
            : <button type="button" className="ghost-button" onClick={() => { setOpen(false); onBuild() }}>回看开发记录</button>}
        </div>
        <div>
          <section><strong>用例或预期需要核对</strong><p>{hasCases ? '对照已批准的需求，补充输入、预期和覆盖局限。' : '缺少已批准的验收标准，请人工核对需求与用例。'}</p></section>
          {hasCases && <button type="button" className="ghost-button" onClick={() => inspect('[data-criteria-panel] details.acceptance-coverage, [data-criteria-panel] > p')}>对照标准与用例</button>}
        </div>
        <div>
          <section><strong>可能与运行环境有关</strong><p>检查依赖、路径和退出码，避免误改业务逻辑。</p></section>
          <button type="button" className="ghost-button" onClick={() => inspect('.test-report .test-full-log')}>查看完整日志</button>
        </div>
        {scope.discussMaterial && <div>
          <section><strong>还不确定原因</strong><p>只引用上方报告摘要与关键行，发送前可移除。</p></section>
          <button type="button" className="ghost-button" onClick={() => {
            setOpen(false)
            scope.discussMaterial?.({ materialId: report.id, materialTitle: report.title,
              version: report.recordedAt, label: report.title, excerpt: [report.result, excerpt].filter(Boolean).join('\n') })
          }}>带到答疑</button>
        </div>}
      </div>
    </ReviewDialog>}
  </div>
}
