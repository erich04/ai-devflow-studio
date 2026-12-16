import { useLayoutEffect, useState } from 'react'

/** The user downloads an uncommitted draft. No renderer file path or project write. */
export function CaseDownload({ content, name, children }: { content: string; name: string; children: string }) {
  const [source, setSource] = useState<{ content: string; url: string }>()
  // Make the download actionable on the first visible frame, including after edits.
  useLayoutEffect(() => {
    const type = name.endsWith('.txt') ? 'text/plain' : name.endsWith('.md') ? 'text/markdown' : 'application/json'
    if (typeof URL.createObjectURL !== 'function') {
      setSource({ content, url: 'data:' + type + ';charset=utf-8,' + encodeURIComponent(content) })
      return
    }
    const url = URL.createObjectURL(new Blob([content], { type: type + ';charset=utf-8' }))
    setSource({ content, url })
    return () => URL.revokeObjectURL(url)
  }, [content, name])
  return <a className="ghost-button" download={name} href={source?.content === content ? source.url : undefined}>{children}</a>
}
