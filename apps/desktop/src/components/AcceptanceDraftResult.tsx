import { useEffect, useMemo, useRef, useState } from 'react'
import {
  cliOutcome, compileNodeAcceptancePlan, type AcceptanceExpectation,
  type ApprovedCriteria, type compileNodeAcceptanceBrief,
} from '@ai-devflow/shared'
import type { DraftPreview, DraftResult } from '../../electron/acceptance-draft-service'
import { getDesktopApi } from '../desktop-api'
import { ipcErrorMessage } from '../app/ipc-error'
import { ReviewDialog } from './ReviewDialog'
import { CaseDownload } from './CaseDownload'

function outcome(data: AcceptanceExpectation) {
  const { stdout, stderr, exitCode } = cliOutcome(data)
  return `输出 ${JSON.stringify(stdout)}${stderr ? ' · 错误输出 ' + JSON.stringify(stderr) : ''} · 退出码 ${exitCode}`
}

export function AcceptanceDraftResult({ approval, result }: {
  approval: ApprovedCriteria
  result: { json: string; needsModel: boolean }
}) {
  const call = getDesktopApi()?.draftAcceptanceCases
  const [preview, setPreview] = useState<DraftPreview>()
  const [draft, setDraft] = useState<DraftResult>()
  const ticket = useRef<string | undefined>(undefined)
  const [busy, setBusy] = useState<'prepare' | 'run'>()
  const [error, setError] = useState('')
  const serial = useRef(0)
  const brief = useMemo(() => JSON.parse(result.json) as ReturnType<typeof compileNodeAcceptanceBrief>, [result.json])
  const plan = useMemo(() => draft && compileNodeAcceptancePlan(JSON.parse(draft.json)), [draft])

  function release(id?: string) {
    if (id && call) void call({ type: 'cancel', ticket: id }).catch(() => {})
  }
  function cancel() {
    serial.current++
    release(ticket.current)
    ticket.current = undefined
    setPreview(undefined)
    setBusy(undefined)
  }
  useEffect(() => () => {
    serial.current++
    release(ticket.current)
    ticket.current = undefined
  }, [call])

  async function request(step: 'prepare' | 'run') {
    if (!call || busy || result.needsModel || (step === 'run' && !preview)) return
    const id = ++serial.current
    setError('')
    setBusy(step)
    if (step === 'run') setPreview(undefined)
    try {
      const response = await call(step === 'prepare'
        ? { type: step, runId: approval.runId, artifactId: approval.artifactId, revisionDigest: approval.revisionDigest, brief: result.json }
        : { type: step, ticket: preview!.ticket })
      if (id !== serial.current) {
        if (response.type === 'preview') release(response.ticket)
        return
      }
      if (response.type === 'preview') {
        ticket.current = response.ticket
        setPreview(response)
      } else if (response.type === 'draft') {
        ticket.current = undefined
        setDraft(response)
      }
    } catch (err) {
      if (id === serial.current) setError(ipcErrorMessage(err, '请重新核对执行环境和测试示例。'))
    } finally {
      if (id === serial.current) setBusy(undefined)
    }
  }
  return <section className="acceptance-fields case-drafts" aria-label="测试简报">
    <strong>需求 v{approval.revision} · {brief.criteria.length} 条标准 · <code>{brief.entry}</code></strong>
    {!draft && <p className="meta">已校验简报格式。{result.needsModel ? '有待补充的示例，本页不会联网。填齐示例即可在桌面端断网起草。'
      : !call ? '打开 Electron 桌面端可以直接核对旧版并生成草稿。'
      : '可以先核对要读取的版本和输入。确认后才在断网容器里运行基线。'}</p>}
    <div className="case-actions">
      {call && !result.needsModel && !draft && <button type="button" className="primary-button" disabled={!!busy}
        onClick={() => void request('prepare')}>{busy === 'prepare' ? '读取执行范围…' : busy === 'run' ? '正在生成草稿…' : '核对基线并起草'}</button>}
      {busy === 'run' && <button type="button" className="text-button" onClick={cancel}>停止起草</button>}
      <CaseDownload name="brief.json" content={result.json}>下载简报</CaseDownload>
    </div>
    {error && <p role="alert">{error}</p>}
    {preview && <ReviewDialog title="核对断网执行范围" confirmLabel="运行基线并生成草稿"
      onCancel={cancel} onConfirm={() => void request('run')}>
      <p>{preview.source === 'workspace' ? '本次编码工作区的原始提交' : '本地项目当前提交，请确认它仍是所需的旧版'}
        {' '}<code title={preview.baseCommitSha}>{preview.baseCommitSha.slice(0, 12)}</code></p>
      <p>仅用已提交的 {brief.files.length} 个文件。入口 <code>{brief.entry}</code></p>
      <pre className="workflow-confirm-text">{brief.files.join('\n')}</pre>
      <p>共 {preview.caseCount} 个示例，每个在单独的断网容器运行。镜像摘要 <code title={preview.imageDigest}>{preview.imageDigest.slice(0, 12)}</code></p>
      {brief.criteria.map(row => <section key={row.id}>
        <strong>{row.id} · {row.kind === 'change' ? '变更' : '回归'} · {row.requirement}</strong>
        {'examples' in row && row.examples.map((example, i) => <p key={i}>
          参数 <code>{JSON.stringify(example.argv)}</code> · 预期{outcome(example.after)}
        </p>)}
      </section>)}
      <p className="meta">不读取未提交的修改，不调用模型，不写入项目。草稿供复核，不能代替正式测试。</p>
    </ReviewDialog>}
    {draft && plan && <section aria-label="待人工复核的用例草稿" className="draft-output">
      <div className="acceptance-controls">
        <strong>待人工复核 · {plan.cases.length} 个用例</strong>
        <CaseDownload name="tests.draft.json" content={draft.json}>下载用例草稿</CaseDownload>
      </div>
      <p>基线 <code title={draft.baseCommitSha}>{draft.baseCommitSha.slice(0, 12)}</code> 已运行，新版本尚未验证。</p>
      <ol>{plan.cases.map(test => <li key={test.id}>
        <strong>{test.id} · {test.kind === 'change' ? '行为应改变' : '行为应保持'}</strong>
        <p>输入 <code>{JSON.stringify(test.argv)}</code></p>
        <p>旧版实际{outcome(test.before)}</p><p>新版预期{outcome(test.after)}</p>
      </li>)}</ol>
      <p className="meta">核对后再将草稿作为后续编码任务的验收计划。当前页面不会改变任何通过记录。</p>
    </section>}
    <details className="acceptance-streams">
      <summary>导出格式与命令行用法</summary>
      <textarea readOnly aria-label="brief.json" spellCheck={false} rows={7} value={result.json}
        onFocus={event => event.target.select()} />
      <p className="meta">在 DevFlow 源码库配置固定镜像 DEVFLOW_ACCEPTANCE_IMAGE，使用改动前的完整提交号。</p>
      <code>corepack pnpm delivery:tests draft brief.json tests.draft.json &lt;项目目录&gt; &lt;基线提交&gt;{result.needsModel ? ' --deepseek' : ''}</code>
      {result.needsModel && <p className="meta">这条命令会调用付费模型，确认数据与预算授权后才能执行。</p>}
      <p className="meta">人工复核草稿，保存为项目的 .devflow/acceptance.json，在编码前提交。测试阶段用断网容器比对基线和新版本。</p>
    </details>
  </section>
}
