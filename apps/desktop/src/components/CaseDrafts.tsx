import { useState } from 'react'
import { publicAcceptanceText, type ApprovedCriteria } from '@ai-devflow/shared'
import type { DiscussionMaterial } from '../app/discussion-reference'
import { ReviewDialog } from './ReviewDialog'
import { CaseDownload } from './CaseDownload'

type Scenario = {
  criterion: ApprovedCriteria['items'][number]
  kind: string
  actions: string
  expected: string
  limits: string
}

function describe(row: Scenario) {
  return [row.criterion.text, '输入与步骤　' + row.actions, '预期　' + row.expected,
    '未覆盖　' + (row.limits || '尚未说明，需要人工核对')].join('\n')
}

/** The caller keys the scope to one approved clarification revision. Cases remain
 * local working material. They do not participate in traceAcceptance or sign-off. */
export function useCaseDrafts(approval: ApprovedCriteria, discuss?: (ref: DiscussionMaterial) => void) {
  const [rows, setRows] = useState<Scenario[]>([])
  const [editing, setEditing] = useState<{ row: Scenario; index: number }>()
  const [error, setError] = useState('')
  const start = (id: string) => {
    const criterion = approval.items.find(item => item.id === id)
    if (!criterion) return
    setEditing({ row: { criterion, kind: '主要场景', actions: '', expected: criterion.text, limits: '' }, index: rows.length })
    setError('')
  }
  const patch = (data: Partial<Scenario>) => {
    if (editing) setEditing({ ...editing, row: { ...editing.row, ...data } })
    setError('')
  }
  function save() {
    if (!editing) return
    const { row, index } = editing
    try {
      const actions = publicAcceptanceText(row.actions, 4096).trim()
      const expected = publicAcceptanceText(row.expected, 4096).trim()
      const limits = row.limits.trim() ? publicAcceptanceText(row.limits, 2048).trim() : ''
      publicAcceptanceText(row.criterion.text, 8192)
      if (!actions || !expected) return setError('请填写输入或步骤，并写明预期结果。')
      const next = rows.slice()
      next[index] = { ...row, actions, expected, limits }
      setRows(next)
      setEditing(undefined)
    } catch { setError('请移除敏感信息和本机路径，或缩短内容后再加入。') }
  }
  const version = '需求 v' + approval.revision
  const document = ['# 测试用例草稿 · ' + version, '尚未执行，不计入测试证据。', '需求摘要 ' + approval.revisionDigest,
    ...rows.map((row, i) => `## ${i + 1}. ${row.criterion.id} · ${row.kind}\n\n` + describe(row).replace(/^/gmu, '    '))].join('\n\n') + '\n'
  const panel = <>
    {editing && <ReviewDialog title={editing.row.criterion.id + ' · ' + version + ' · 用例草稿'}
      confirmLabel={editing.index < rows.length ? '保存用例' : '加入用例草稿'}
      disabled={!editing.row.actions.trim() || !editing.row.expected.trim()} onConfirm={save} onCancel={() => setEditing(undefined)}>
      <p>{editing.row.criterion.text}</p>
      <label>场景
        <select value={editing.row.kind} onChange={ev => patch({ kind: ev.target.value })}>
          {['主要场景', '边界条件', '异常处理', '回归检查'].map(kind => <option key={kind}>{kind}</option>)}
        </select>
      </label>
      <label>操作步骤或输入<textarea maxLength={4096} value={editing.row.actions}
        placeholder="填写请求、程序输入或操作步骤，例如 GET /api/items" onChange={ev => patch({ actions: ev.target.value })} /></label>
      <label>预期结果<textarea maxLength={4096} value={editing.row.expected} onChange={ev => patch({ expected: ev.target.value })} /></label>
      <label>未覆盖的情况<textarea maxLength={2048} value={editing.row.limits}
        placeholder="选填，例如未检查升序和跨页筛选" onChange={ev => patch({ limits: ev.target.value })} /></label>
      {error && <p role="alert">{error}</p>}
      <p className="meta">草稿只在本页保留。不会运行代码、调用模型或改变测试结果。</p>
    </ReviewDialog>}
    {rows.length > 0 && <section className="case-drafts" aria-label="本页用例草稿">
      <div className="acceptance-controls">
        <strong>本页用例草稿 · {rows.length} 条</strong>
        <CaseDownload name={`test-cases-v${approval.revision}.md`} content={document}>下载用例清单</CaseDownload>
      </div>
      <p className="meta">尚未执行。离开页面前请下载，答疑只会插入引用。</p>
      <ol>{rows.map((row, index) => <li key={index}>
        <strong>{row.criterion.id} · {row.kind}</strong>
        <p>{describe(row)}</p>
        <div className="case-actions">
          <button type="button" className="text-button" onClick={() => { setError(''); setEditing({ row, index }) }}>编辑用例</button>
          {discuss && <button type="button" className="text-button" onClick={() => discuss({
            materialId: JSON.stringify([approval.artifactId, approval.revisionDigest, row.criterion.id, index]),
            materialTitle: row.criterion.id + ' · 用例草稿', version, excerpt: describe(row),
          })}>带到答疑</button>}
          <button type="button" className="text-button"
            onClick={() => setRows(items => items.filter((_, i) => i !== index))}>移出草稿</button>
        </div>
      </li>)}</ol>
    </section>}
  </>
  return { start, panel }
}
