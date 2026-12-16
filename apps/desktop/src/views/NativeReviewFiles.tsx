import { useMemo, useState } from 'react'
import type { CodingHarnessSnapshot } from '@ai-devflow/shared'
import { MAX_REFERENCE_LABEL, type DiscussionMaterial } from '../app/discussion-reference'
import { ReviewDialog } from '../components/ReviewDialog'
import { nativeReviewLines, type NativeFile, type NativeRow } from './native-review-lines'

type Target = { title: string; row?: NativeRow | undefined }
export type NativeNote = { title: string; opinion: string }
type Props = {
  revision: NonNullable<CodingHarnessSnapshot['revision']>
  onRead(path: string): void
  onDiscuss?: ((material: DiscussionMaterial) => void) | undefined
  onAdd?: ((note: NativeNote) => void) | undefined
}

function FileReview({ revision, file, onRead, onDiscuss, onAdd }: Props & { file: NativeFile }) {
  const rows = useMemo(() => nativeReviewLines(file), [file.diff, file.path, file.truncated, file.binary, file.numbered])
  const [target, setTarget] = useState<Target>()
  const [opinion, setOpinion] = useState('')
  const version = '修订 ' + revision.digest.slice(0, 12)
  const lineTitle = (row: NativeRow) => `${row.side === '旧版' ? file.sourcePath ?? file.path : file.path} · ${row.side}第 ${row.number} 行`
  const isNew = (row: NativeRow) => file.newLines?.[row.side === '新版' ? 'added' : 'removed'].includes(row.number)
  const open = (row?: NativeRow) => {
    setTarget({ title: row ? lineTitle(row) : file.path, row })
    setOpinion('')
  }
  const discuss = () => {
    if (!target) return
    const { title, row } = target
    onDiscuss?.({
      materialId: JSON.stringify([revision.digest, file.path, row?.side, row?.number]),
      materialTitle: title, version, label: `${version} · ${title}`.slice(0, MAX_REFERENCE_LABEL),
      ...(row && { excerpt: row.text }),
    })
    setTarget(undefined)
  }
  return <>
    <div className="native-file-meta">
      <code>{file.sourcePath ? file.sourcePath + ' → ' : ''}{file.path}</code>
      <span>{({ create: '新增', update: '修改', delete: '删除', rename: '重命名', mode_change: '权限变化' } as Record<string, string>)[file.kind] ?? file.kind}</span>
      {file.changedSinceLastReview !== undefined && <strong>{file.changedSinceLastReview ? '相对上一版有修改' : '与上一版相同'}</strong>}
      {(onAdd || onDiscuss) && <button type="button" onClick={() => open()}>批注文件</button>}
    </div>
    {rows && <div className="native-changes" aria-label="相对基线的差异">
      {rows.map(row => <button type="button" key={row.side + row.number} data-side={row.side}
        aria-label={'批注 ' + (row.side === '旧版' ? file.sourcePath ?? file.path : file.path) + ' ' + row.side + '第 ' + row.number + ' 行'} aria-haspopup="dialog" disabled={!onAdd && !onDiscuss}
        onClick={() => { if (window.getSelection()?.isCollapsed !== false) open(row) }}>
        <span>{row.number}</span><span>{row.side === '新版' ? '+' : '−'}</span><code>{row.text || ' '}</code>
        {isNew(row) && <strong className="native-new" title="与上一个候选版本相比，这一行有新改动">新</strong>}
      </button>)}
    </div>}
    <details open={!rows}>
      <summary>{rows ? '查看文件前后内容' : file.binary ? '二进制文件' : '查看原始审查内容'}</summary>
      <pre>{file.diff}</pre>
      {file.truncated && <button onClick={() => onRead(file.path)}>改动较长，逐页查看全文</button>}
    </details>
    {target && <ReviewDialog title={target.title} onCancel={() => setTarget(undefined)}
      confirmLabel={onAdd ? '加入修订清单' : undefined} disabled={!opinion.trim()}
      onConfirm={() => {
        if (!opinion.trim() || !onAdd) return
        onAdd({ title: target.title, opinion: opinion.trim() })
        setTarget(undefined)
      }}
      secondary={onDiscuss && <button type="button" className="ghost-button" onClick={discuss}>带到答疑</button>}>
      <p className="meta">{version} · 仅针对当前候选</p>
      {target.row && <pre className="workflow-confirm-text">{target.row.text}</pre>}
      {onAdd && <label>修改意见<textarea value={opinion} maxLength={1000} onChange={event => setOpinion(event.target.value)} /></label>}
      <p className="meta">{onAdd && '清单只加入位置与意见。'}{onDiscuss && '答疑先插入引用，发送前可以移除。'}</p>
    </ReviewDialog>}
  </>
}

export function NativeReviewFiles(props: Props) {
  const [selectedPath, setSelectedPath] = useState<string>()
  const { files } = props.revision
  const file = files.find(item => item.path === selectedPath) ?? files[0]
  if (!file) return <p>本次没有文件改动。请根据当前任务核对验证依据。</p>
  return <div className="native-review-files">
    {files.length > 1 && <nav className="native-file-tabs" aria-label="候选文件">
      {files.map(item => <button key={item.path} type="button" aria-pressed={item.path === file.path} onClick={() => setSelectedPath(item.path)} title={item.path}>{item.path}</button>)}
    </nav>}
    <FileReview key={file.path} {...props} file={file} />
  </div>
}
