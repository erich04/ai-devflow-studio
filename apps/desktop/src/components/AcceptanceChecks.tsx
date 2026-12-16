import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ApprovedCriteria, CriterionTrace, TestEvidence } from '@ai-devflow/shared'
import {
  describeLine, lineLabel, MAX_LINKS, readChecks, resolveLinkSource, reviewDraft, sameLine, serializeChecks,
  type Anchor, type Checks, type LinkInput, type LinkSource, type ReviewDraft, type UserCheck,
} from '../app/acceptance-links'
import { CaseDownload } from './CaseDownload'
import { ReviewDialog } from './ReviewDialog'
import './acceptance-checks.css'

type Snapshot = { id: string; source: LinkSource; checks: Checks; persistent: boolean }
type Row = Pick<CriterionTrace, 'id' | 'text'> & { result: string }
const verdicts = { ok: '符合预期', issue: '需返修', todo: '尚未判断' }
const key = (source: LinkSource) => 'devflow-checks:' + source.key

function initial(id: string, source: LinkSource, approval: ApprovedCriteria): Snapshot {
  try {
    return { id, source, checks: readChecks(source, approval, localStorage.getItem(key(source))), persistent: true }
  } catch {
    return { id, source, checks: {}, persistent: false }
  }
}

function report(rows: Row[], data: Snapshot, approval: ApprovedCriteria) {
  return ['验收核对清单', '需求 v' + approval.revision + ' · ' + approval.revisionDigest, '交付提交 ' + data.source.sha,
    '个人核对供复查参考，审批和自动验证结果以原记录为准。', '',
    ...rows.flatMap(row => {
      const check = data.checks[row.id]
      return [row.id + '　' + row.text, '自动验证 · ' + row.result, '人工核对 · ' + verdicts[check?.verdict ?? 'todo'],
        ...(check?.anchors.map(a => '位置 · ' + describeLine(data.source, a)) ?? []), '']
    })].join('\n')
}

/** The approved criteria, commit and exact test have already been matched by
 * the coverage panel. A manual check never feeds back into a passing result. */
export function useAcceptanceChecks(input: LinkInput | undefined, approval: ApprovedCriteria, evidence: TestEvidence | undefined,
  rows: Row[], onRepair?: (draft: ReviewDraft) => void) {
  const [loaded, setLoaded] = useState<Snapshot>()
  const [editing, setEditing] = useState<{ id: string; row: Row; at?: Anchor | undefined }>()
  const id = input && evidence && JSON.stringify([
    input.account, input.run.projectId, input.run.id, input.run.pullRequestUrl,
    input.run.nodes.map(n => [n.id, n.stage]), input.delivery,
    input.diffs.filter(diff => diff.id === input.delivery.diffArtifactId),
    evidence.id, evidence.runId, evidence.nodeId, evidence.projectId, evidence.sourceCommitSha,
    evidence.createdAt, evidence.status, evidence.exitCode, evidence.execution?.acceptance?.baseCommitSha,
    approval.runId, approval.artifactId, approval.revisionDigest,
  ])
  useEffect(() => {
    if (!input || !id || !evidence || loaded?.id === id) return
    let current = true
    void resolveLinkSource({ ...input, approval, evidence }).then(source => {
      if (current && source) setLoaded(initial(id, source, approval))
    }).catch(() => { if (current) setLoaded(undefined) })
    return () => { current = false }
  }, [id, input, approval, evidence, loaded?.id])
  useEffect(() => { setEditing(undefined) }, [id])
  if (!id || !loaded || loaded.id !== id) return
  const { checks, source } = loaded
  const issues = rows.filter(row => checks[row.id]?.verdict === 'issue').length
  const passed = rows.filter(row => checks[row.id]?.verdict === 'ok').length

  function save(snapshot: Snapshot, row: Row, entry: UserCheck) {
    let values = snapshot.checks
    let persistent = snapshot.persistent
    if (persistent) {
      const latest = initial(snapshot.id, snapshot.source, approval)
      if (!latest.persistent) persistent = false
      else if (JSON.stringify(latest.checks[row.id]) !== JSON.stringify(values[row.id])) {
        setLoaded(latest)
        return '另一窗口已修改这一条。请返回后重新核对。'
      } else values = latest.checks
    }
    const next = { ...values }
    if (!entry.anchors.length && entry.verdict === 'todo') delete next[row.id]
    else next[row.id] = entry
    try {
      const serialized = serializeChecks(source, approval, next)
      if (persistent) {
        if (Object.keys(next).length) localStorage.setItem(key(source), serialized)
        else localStorage.removeItem(key(source))
      }
    } catch { persistent = false }
    setLoaded({ ...snapshot, checks: next, persistent })
    setEditing(undefined)
    return ''
  }

  return {
    hasVerdicts: issues + passed > 0,
    needsRepair: (criterionId: string) => checks[criterionId]?.verdict === 'issue',
    toolbar: <div className="acceptance-personal">
      <div className="acceptance-controls">
        <strong>我的核对 · {passed} 条符合 · {issues} 条需返修</strong>
        {issues > 0 && onRepair && <button type="button" className="ghost-button"
          onClick={() => onRepair(reviewDraft(source, approval, checks))}>带 {issues} 条问题去返修</button>}
        <CaseDownload name="acceptance-checks.txt" content={report(rows, loaded, approval)}>下载核对清单</CaseDownload>
      </div>
      <p className="meta">{loaded.persistent ? '标记和行号只存本机' : '无法保存到本机，标记仅保留在当前页面'}，不改变测试结果或审批。</p>
    </div>,
    row: (row: Row) => {
      const check = checks[row.id]
      return <div className="check-links">
        <button className="text-button" type="button" aria-label={'核对 ' + row.id + ' 的实现'}
          onClick={() => setEditing({ id, row, at: check?.anchors[0] })}>核对实现</button>
        {check && <span className={check.verdict === 'issue' ? 'check-issue' : 'meta'}>我的判断 · {verdicts[check.verdict]}</span>}
        {check?.anchors.map(a => <button className="check-location" type="button" key={describeLine(source, a)}
          onClick={() => setEditing({ id, row, at: a })}>{describeLine(source, a)}</button>)}
      </div>
    },
    editor: editing?.id === id && <CheckEditor row={editing.row} source={source} initial={checks[editing.row.id]}
      at={editing.at} close={() => setEditing(undefined)} save={entry => save(loaded, editing.row, entry)} />,
  }
}

const pageSize = 60
function CheckEditor({ row, initial, at, source, close, save }: {
  row: Row; initial: UserCheck | undefined; at: Anchor | undefined; source: LinkSource
  close(): void; save(entry: UserCheck): string
}) {
  const [file, setFile] = useState(at?.file ?? 0)
  const [verdict, setVerdict] = useState<UserCheck['verdict']>(initial?.verdict ?? 'todo')
  const [anchors, setAnchors] = useState<Anchor[]>(initial?.anchors ?? [])
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [offset, setOffset] = useState(() => {
    const index = at && source.files[at.file]?.lines.findIndex(item => item.side === at.side && item.line === at.line)
    return Math.floor(Math.max(0, index ?? 0) / pageSize) * pageSize
  })
  const target = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    // The linked row can be well below the first screen, even on the correct page.
    target.current?.scrollIntoView?.({ block: 'center', inline: 'nearest' })
  }, [at])
  const lines = source.files[file]?.lines ?? []
  const shown = query ? lines.filter(item => item.text.toLowerCase().includes(query.trim().toLowerCase())) : lines
  const toggle = (a: Anchor) => {
    if (anchors.some(other => sameLine(other, a))) setAnchors(anchors.filter(other => !sameLine(other, a)))
    else if (anchors.length < MAX_LINKS) setAnchors([...anchors, a])
  }
  return <ReviewDialog title={'核对实现 · ' + row.id} confirmLabel="保存核对" disabled={!!error}
    onCancel={close} onConfirm={() => setError(save({ verdict, anchors }))}
    secondary={(!!anchors.length || verdict !== 'todo') && <button type="button" className="ghost-button"
      onClick={() => { setAnchors([]); setVerdict('todo') }}>清除选择</button>}>
    <strong>{row.text}</strong>
    <p className="meta">自动验证 · {row.result}　交付提交 · {source.sha.slice(0, 12)}</p>
    <fieldset className="check-verdict">
      <legend>我的判断</legend>
      {(['todo', 'ok', 'issue'] as const).map(option => <label key={option}>
        <input type="radio" name="criterion-verdict" checked={verdict === option}
          onChange={() => setVerdict(option)} />{verdicts[option]}
      </label>)}
    </fieldset>
    {source.files.length > 0 ? <section className="check-files" aria-label="本次交付的改动">
      <label>改动文件
        <select value={file} onChange={event => { setFile(Number(event.target.value)); setOffset(0); setQuery('') }}>
          {source.files.map((item, n) => <option key={item.path} value={n}>{item.path}</option>)}
        </select>
      </label>
      {lines.length > 0 ? <>
        <p className="meta">点选相关的改动行，最多 {MAX_LINKS} 处。新增行看新版本，删除行看原版本。行号不能证明功能通过。</p>
        {lines.length > 12 && <input type="search" placeholder="搜索本文件的改动" aria-label="搜索改动行"
          value={query} onChange={event => { setQuery(event.target.value); setOffset(0) }} />}
        {shown.length ? <div className="check-lines" key={file + '-' + offset + '-' + query} data-raw-material>
          {shown.slice(offset, offset + pageSize).map(line => {
            const anchor = { file, side: line.side, line: line.line }
            const selected = anchors.some(a => sameLine(a, anchor))
            return <button type="button" key={lineLabel(line)} aria-pressed={selected} data-side={line.side}
              ref={at && sameLine(anchor, at) ? target : undefined}
              disabled={!selected && anchors.length >= MAX_LINKS} onClick={() => toggle(anchor)}>
              <span>{selected ? '✓' : line.side === 'old' ? '−' : '+'} {lineLabel(line)}</span>
              <code>{line.text || '（空行）'}</code>
            </button>
          })}
        </div> : <p className="meta">没有匹配的改动行。</p>}
        {shown.length > pageSize && <div className="check-links">
          <button type="button" disabled={!offset} className="text-button" onClick={() => setOffset(offset - pageSize)}>上一页</button>
          <span>{offset + 1} – {Math.min(offset + pageSize, shown.length)} / {shown.length}</span>
          <button type="button" disabled={offset + pageSize >= shown.length} className="text-button"
            onClick={() => setOffset(offset + pageSize)}>下一页</button>
        </div>}
      </> : <p className="meta">文件没有可定位的文本行，请到原始提交核对。</p>}
      {!!anchors.length && <div className="check-links">已选 {anchors.length} 处
        {anchors.map(a => <button type="button" className="check-location" key={describeLine(source, a)}
          onClick={() => toggle(a)} aria-label={'移除 ' + describeLine(source, a)}>{describeLine(source, a)} ×</button>)}
      </div>}
    </section> : <p className="meta">没有可核对的完整改动，请到原始提交对照。可以单独记录人工判断。</p>}
    {error && <p role="alert">{error}</p>}
  </ReviewDialog>
}
