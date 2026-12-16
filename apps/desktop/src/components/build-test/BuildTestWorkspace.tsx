import { TestFailureTriage } from './TestFailureTriage'
import { TestExecutionDetails } from '../TestExecutionDetails'
import { BuildTestText } from './BuildTestTerms'
import { memo, useRef, useState } from 'react'
import { LineOpinion, lineLabel } from './LineOpinion'
import type { BuildTestMaterialView, DiffRowView } from '../../app/build-test/material'
import { gateGridStyle } from '../../app/gate-decision/layout'
import { parseBlockKey, type BlockKey } from '../../app/gate-decision/material'
import { GateMarker } from '../gate-page/GateMarker'
import { MarginColumn } from '../gate-page/MarginColumn'
import { MarginHeader } from '../gate-page/MarginHeader'
import { MaterialFrame } from '../gate-page/MaterialFrame'
import { useDecisionWorkspace } from '../gate-page/useDecisionWorkspace'
export function BuildTestWorkspace({ material, reading, openVersion, showCurrent, onBuild, onRepair, hasCases }: {
  onRepair?: ((evidenceId: string) => void) | undefined
  onBuild?: (() => void) | undefined; hasCases?: boolean
  material: BuildTestMaterialView; reading?: string | undefined; openVersion(id: string): void; showCurrent(): void }) {
  const layout = useDecisionWorkspace(material.signature, Boolean(reading))
  return <div ref={layout.workspaceRef} className="gate-workspace build-test-workspace" data-layout={layout.mode} style={gateGridStyle(layout.mode)}>
    <div className="gate-margin-head"><MarginHeader narrow={layout.narrow} unlocated={layout.unlocated} /></div>
    <div className="gate-material-head" data-first-layer>
      {material.banner ? <div className="gate-history-banner"><p>{material.banner} <button type="button" className="text-button" onClick={showCurrent}>返回当前材料</button></p></div> : null}
      <div className="gate-material-header"><strong>{material.header}</strong>{material.recordedAt ? <span className="meta">{material.recordedAt}</span> : null}</div>
      {material.subline ? <p className="meta"><BuildTestText text={material.subline} /></p> : null}
      {!reading && onBuild && material.reports[0] && <TestFailureTriage key={material.signature} report={material.reports[0]} hasCases={!!hasCases} onBuild={onBuild} onRepair={onRepair} />}
      {material.list.length > 1 ? <details className="artifact-reading-tools"><summary>阅读工具</summary><label>阅读版本<select aria-label="阅读改动或测试报告" value={reading ?? ''} onChange={e => e.target.value ? openVersion(e.target.value) : showCurrent()}><option value="">当前材料</option>{material.list.map(item => <option key={item.id} value={item.id}>{item.text}</option>)}</select></label></details> : null}
    </div>
    <MaterialFrame materialRef={layout.materialRef} testId="build-test-material" mode={layout.mode} boxes={layout.layout.boxes} newBlocks={material.newBlocks} bars={material.bars} onBlockLink={layout.onBlockLink} onCardLink={layout.onCardLink} onBarActivate={layout.onBarActivate}>
      <BuildTestMaterial key={material.signature} material={material} markers={layout.markers} />
    </MaterialFrame>
    {layout.narrow ? null : <MarginColumn cards={layout.cards} tops={layout.layout.tops} minHeight={layout.layout.minHeight} linkedIds={layout.linkedIds} flashing={layout.flashing} marginRef={layout.marginRef} onLink={layout.onCardLink} />}
  </div>
}
const attributes = (key: BlockKey) => { const { start, end } = parseBlockKey(key); return { 'data-block-start': start, 'data-block-end': end } }
const BuildTestMaterial = memo(function BuildTestMaterial({ material, markers }: { material: BuildTestMaterialView; markers: Readonly<Record<string, readonly string[]>> }) {
  const change = material.change
  const [selectedFile, setSelectedFile] = useState(0)
  const [opinion, setOpinion] = useState<{ file: string; row: DiffRowView }>()
  const files = useRef<HTMLElement>(null)
  const jumpTo = (index: number) => {
    setSelectedFile(index)
    const file = files.current?.querySelectorAll<HTMLElement>('.change-file')[index]
    file?.focus({ preventScroll: true })
    file?.scrollIntoView({ block: 'start' })
  }
  const mark = (key: BlockKey) => markers[key]?.length ? <span className="gate-markers">{markers[key]!.map(id => <GateMarker key={id} cardId={id} />)}</span> : null
  return <>
    {material.placeholder ? <p role="status" className="test-report-placeholder">{material.placeholder}</p> : null}
    {material.progress ? <><p><BuildTestText text={material.progress.intro} /></p><ol className="coding-progress">{material.progress.steps.map(step => <li key={step.key} {...attributes(step.key)}>{step.state === 'done' ? '✓ ' : step.state === 'paused' ? '暂停 · ' : '正在 · '}{step.text}{mark(step.key)}</li>)}</ol></> : null}
    {change ? <section className="change-material" ref={files}>
      {change.files.length > 1 && <nav className="change-file-nav" aria-label="改动文件">
        {change.files.map((file, index) => <button className="ghost-button" type="button" key={file.path} title={file.path} aria-pressed={index === selectedFile}
          onClick={() => jumpTo(index)}><code data-raw-material>{file.path}</code></button>)}
      </nav>}
      {opinion && <LineOpinion id={change.id} version={change.version} {...opinion} close={() => setOpinion(undefined)} />}
      {change.unverified ? <p className="gate-note gate-note--block">{change.unverified}</p> : null}
      {change.sameAsNote ? <p>{change.sameAsNote}</p> : null}
      {change.files.map(file => <section className="change-file" tabIndex={-1} key={file.path}>
        <header><code data-raw-material>{file.path}</code> <span className="meta">{file.counts} 行</span></header>
        {file.note ? <p className="meta">{file.note}</p> : null}
        <div className="change-file-lines" onKeyDown={event => {
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
          const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button.change-line-number'))
          const index = buttons.indexOf(event.target as HTMLButtonElement)
          if (index < 0) return
          event.preventDefault()
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : index + (event.key === 'ArrowUp' ? -1 : 1)
          buttons[next]?.focus()
        }}>{file.rows.map(row => <div key={row.key} {...attributes(row.key)} className={`change-row change-row--${row.kind}${row.isNew ? ' is-new' : ''}`} aria-description={row.aria || undefined}>
          {row.kind === 'add' || row.kind === 'del' ? <button type="button" className="change-line-number"
            tabIndex={row === file.rows.find(item => item.kind === 'add' || item.kind === 'del') ? 0 : -1}
            aria-description="用上下键切换行，回车批注或讨论"
            aria-label={`批注 ${file.path} ${lineLabel(row)}`} title="讨论或批注这一行"
            onClick={() => setOpinion({ file: file.path, row })}>{row.oldLine ?? row.newLine}</button> : <span className="change-line-number" />}
          {row.isNew && <span className="change-line-new">新</span>}
          <span className="change-line-sign" aria-hidden="true">{row.kind === 'del' ? '−' : row.kind === 'add' ? '+' : ''}</span>
          {row.kind === 'add' || row.kind === 'del' ? <code data-raw-material onClick={() => {
            if (window.getSelection()?.isCollapsed !== false) setOpinion({ file: file.path, row })
          }}>{row.text || ' '}</code> : <span className="meta">{row.text}</span>}{mark(row.key)}
        </div>)}</div>
      </section>)}
    </section> : null}
    {material.reports.map(report => <section className="test-report" key={report.id}>
      <h3>{report.title}</h3><p className="meta">{report.recordedAt}</p><p>{report.result}</p>
      <p className="meta">{report.facts.filter(fact => !fact.raw).map(fact => fact.text).join(' · ')}</p>
      <TestExecutionDetails execution={report.report.evidence.execution} />
      {report.reusedNote ? <p className="meta">{report.reusedNote}</p> : null}
      <strong>{report.keyLinesLabel}</strong>
      <div className="test-key-lines">{report.keyLines.map(line => <div {...attributes(line.key)} key={line.key}><code data-raw-material>{line.text}</code>{mark(line.key)}</div>)}</div>
      <details className="test-full-log"><summary>{report.fullLogLabel} · 执行命令</summary>
        {report.facts.filter(fact => fact.raw).map((fact, index) => <p key={index}>执行命令 <code data-raw-material>{fact.text}</code></p>)}
        <pre data-raw-material>{report.fullLog}</pre>
      </details>
    </section>)}
  </>
})
