import { useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { CodingHarnessSnapshot } from '@ai-devflow/shared'
import type { DiscussionMaterial } from '../app/discussion-reference'
import { useRevisionDock } from '../components/gate-page/RevisionDock'
import { ReviewDialog } from '../components/ReviewDialog'
import { NativeReviewFiles, type NativeNote } from './NativeReviewFiles'

export function NativeReviewDesk({ revision, editable, onDiscuss, onRead, children, feedback, tools, onDecide }: {
  onDecide(): void
  revision: NonNullable<CodingHarnessSnapshot['revision']>
  editable: boolean
  onDiscuss?: ((material: DiscussionMaterial) => void) | undefined
  onRead(path: string): void
  feedback: string
  tools: ReactNode
  children: (feedback: string) => ReactNode
}) {
  const [notes, setNotes] = useState<NativeNote[]>([])
  const [editing, setEditing] = useState<(NativeNote & { index: number })>()
  const [expanded, setExpanded] = useState(false)
  const dock = useRevisionDock(editable, { count: notes.length, expanded, setExpanded })
  const compose = [...notes.map(note => note.title + '　' + note.opinion), feedback.trim()].filter(Boolean).join('\n')
  const list = <section className="gate-list-panel" aria-label="当前修订意见">
    <header className="gate-list-header"><strong>修订 {revision.digest.slice(0, 12)} · {notes.length} 条意见</strong></header>
    <p className="meta">通过文件或代码行添加意见，确认退回时才交给 Agent。离开当前审查页前请处理清单。</p>
    <ol className="gate-list-items">{notes.map((note, i) => <li key={i}>
      <strong className="gate-list-text">{note.title}</strong>
      <span className="gate-list-text">{note.opinion}</span>
      <button type="button" className="text-button" onClick={() => setEditing({ ...note, index: i })}>编辑</button>
      <button type="button" className="text-button" onClick={() => setNotes(items => items.filter((_, index) => index !== i))}>移出</button>
    </li>)}</ol>
    {editing && <ReviewDialog title={editing.title} confirmLabel="保存意见"
      onCancel={() => setEditing(undefined)} disabled={!editing.opinion.trim()} onConfirm={() => {
        setNotes(items => items.map((item, index) => index === editing.index ? { title: editing.title, opinion: editing.opinion.trim() } : item))
        setEditing(undefined)
      }}>
      <label>修改意见<textarea value={editing.opinion} maxLength={1000}
        onChange={event => setEditing({ ...editing, opinion: event.target.value })} /></label>
    </ReviewDialog>}
    {notes.length > 0 && <button type="button" className="ghost-button" onClick={() => { setExpanded(false); onDecide() }}>前往核对与退回</button>}
    {feedback.trim() && <><b>补充说明</b><p className="gate-list-text">{feedback}</p></>}
    {compose.length > 8000 && <p role="alert">返修意见超过 8,000 字，请精简后退回。</p>}
  </section>
  return <section className="coding-changeset-review native-desk" aria-label="候选修订">
    <header>
      <h4>候选修订 · {revision.summary}</h4>
      {editable && <button type="button" onClick={onDecide}>核对与决定</button>}
      {editable && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>修订清单 {notes.length}</button>}
    </header>
    {editable && expanded && (dock?.target ? createPortal(list, dock.target) : list)}
    <NativeReviewFiles revision={revision} onDiscuss={onDiscuss} onRead={onRead}
      onAdd={editable ? note => {
        setNotes(items => items.some(item => item.title === note.title && item.opinion === note.opinion) ? items : [...items, note])
        setExpanded(true)
      } : undefined} />
    <details className="native-id"><summary>修订标识 · {revision.digest.slice(0, 12)}</summary><p className="meta revision-digest">{revision.digest}</p></details>
    {tools}
    {children(compose)}
  </section>
}
