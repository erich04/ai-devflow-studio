import { useState } from 'react'
import type { DiffRowView } from '../../app/build-test/material'
import { MAX_REFERENCE_LABEL } from '../../app/discussion-reference'
import { checkItemText, MAX_REVISION_ITEM_CHARACTERS } from '../../app/gate-decision/revision-list'
import { ReviewDialog } from '../ReviewDialog'
import { useDecisionPage } from '../gate-page/DecisionPageContext'

export function lineLabel(row: DiffRowView) {
  return row.kind === 'del' ? `旧版第 ${row.oldLine} 行` : `新版第 ${row.newLine} 行`
}

export function LineOpinion({ file, row, id, version, close }: {
  file: string; row: DiffRowView; id: string; version: string; close(): void
}) {
  const scope = useDecisionPage()
  const [error, setError] = useState('')
  const canAdd = scope.view.bar.list.actionable
  const title = `${file} · ${lineLabel(row)}`
  const key = `line:${id}:${row.key}`
  const draft = scope.drafts[key] ?? ''
  const prefix = `${version} · ${title}　`
  const remaining = MAX_REVISION_ITEM_CHARACTERS - prefix.length
  const add = () => {
    if (!draft.trim() || !canAdd) return
    const checked = checkItemText(prefix + draft.trim())
    if (!checked.ok) return setError(checked.message)
    const result = scope.apply({ type: 'addOwn', text: checked.text })
    if (!result.ok && !result.applied) return setError(result.message)
    scope.setDraft(key, undefined)
    scope.setListExpanded(true)
    close()
  }
  const discuss = () => {
    close()
    scope.discussMaterial?.({
      materialId: `${id}#${row.key}`, materialTitle: title, version, excerpt: row.text,
      label: `${version} · ${title}`.slice(0, MAX_REFERENCE_LABEL),
    })
  }
  return <ReviewDialog title={title} confirmLabel={canAdd ? '加入修订清单' : undefined}
    disabled={!draft.trim() || draft.length > remaining} onCancel={close} onConfirm={add}
    secondary={scope.discussMaterial && <button type="button" className="ghost-button" onClick={discuss}>带到答疑</button>}>
    <p className="meta">{version} · {row.aria}</p>
    <pre className="workflow-confirm-text" data-raw-material>{row.text}</pre>
    {canAdd && <label>修改意见<textarea maxLength={Math.max(remaining, 0)} value={draft}
      placeholder="描述这行代码需要怎样修改" onChange={event => { setError(''); scope.setDraft(key, event.target.value || undefined) }} /></label>}
    {remaining < 1 && canAdd && <p role="alert">文件路径太长，请从修订清单手动补充意见。</p>}
    {error && <p role="alert">{error}</p>}
    <p className="meta">{canAdd ? '清单只记录版本、位置和你的意见。' : '当前版本只读。'}{scope.discussMaterial && '带到答疑会引用这一行，发送前可移除。'}</p>
  </ReviewDialog>
}
