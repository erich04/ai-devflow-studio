import { createContext, useContext, useLayoutEffect } from 'react'
import { createPortal } from 'react-dom'
import { useDecisionPage } from './DecisionPageContext'
import { RevisionListPanel } from './RevisionListPanel'

export type RevisionDockState = {
  count: number
  expanded: boolean
  setExpanded: (value: boolean) => void
}

export const RevisionDockContext = createContext<{
  target: HTMLDivElement | null
  register: (value: RevisionDockState | undefined) => void
} | null>(null)

/** The current gate still owns the list, drafts and validation, including in the side pane. */
export function useRevisionDock(toggleEnabled: boolean, { count, expanded, setExpanded }: RevisionDockState) {
  const dock = useContext(RevisionDockContext)
  const register = dock?.register
  useLayoutEffect(() => {
    if (!register || !toggleEnabled) return
    register({ expanded, setExpanded, count })
    return () => register(undefined)
  }, [register, toggleEnabled, count, expanded, setExpanded])
  return dock
}

export function RevisionDock() {
  const { listExpanded, setListExpanded, view } = useDecisionPage()
  const { toggleEnabled, count = 0 } = view.bar.list
  const dock = useRevisionDock(toggleEnabled, { count, expanded: listExpanded, setExpanded: setListExpanded })
  if (!listExpanded || !toggleEnabled) return null
  if (!dock) return <RevisionListPanel />
  return dock.target && createPortal(<RevisionListPanel />, dock.target)
}
