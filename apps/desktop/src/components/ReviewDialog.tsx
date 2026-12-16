import { useId, useLayoutEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/** A local review step. Only the explicit confirmation can start a write. */
export function ReviewDialog({ title, children, confirmLabel, disabled, cancelDisabled, onCancel, onConfirm, secondary }: {
  title: string
  children: ReactNode
  confirmLabel?: string | undefined
  secondary?: ReactNode
  disabled?: boolean
  cancelDisabled?: boolean
  onCancel(): void
  onConfirm(): void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  useLayoutEffect(() => {
    const element = dialog.current!
    const previous = document.activeElement
    if (element.showModal) element.showModal()
    else element.open = true
    cancel.current?.focus({ preventScroll: true })
    return () => {
      element.close?.()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }, [])
  return createPortal(<dialog className="workflow-confirm" ref={dialog} aria-labelledby={titleId} onCancel={event => { event.preventDefault(); if (!cancelDisabled) onCancel() }}>
    <h2 id={titleId}>{title}</h2>
    <div className="workflow-confirm-body">{children}</div>
    <div className="modal-actions">
      <button type="button" ref={cancel} disabled={cancelDisabled} className="ghost-button" onClick={onCancel}>返回检查</button>
      {secondary}
      {confirmLabel && <button type="button" className="primary-button" disabled={disabled} onClick={onConfirm}>{confirmLabel}</button>}
    </div>
  </dialog>, document.body)
}
