import { useEffect, useRef } from 'react'
import type { ReactNode } from 'react'

interface Props {
  labelledBy: string
  className?: string
  busy?: boolean
  onClose: () => void
  restoreFocus?: () => void
  children: ReactNode
}

/** Native modality keeps focus and background interaction inside the dialog. */
export function Dialog({ labelledBy, className = '', busy = false, onClose, restoreFocus, children }: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  const restoreFocusRef = useRef(restoreFocus)
  restoreFocusRef.current = restoreFocus
  useEffect(() => {
    const previousFocus = document.activeElement
    const dialog = ref.current
    dialog?.showModal()
    return () => {
      dialog?.close()
      if (restoreFocusRef.current) restoreFocusRef.current()
      else if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus()
    }
  }, [])
  return <dialog ref={ref} className={`ui-dialog ${className}`} aria-labelledby={labelledBy} aria-busy={busy} tabIndex={-1}
    onKeyDown={(event) => {
      if (event.key !== 'Tab') return
      const dialog = event.currentTarget
      const controls = [...dialog.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex]:not([tabindex="-1"])')]
        .filter((element) => element.getClientRects().length > 0)
      const first = controls[0]
      const last = controls[controls.length - 1]
      if (!first) { event.preventDefault(); dialog.focus(); return }
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
        event.preventDefault(); last.focus()
      } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialog)) {
        event.preventDefault(); first.focus()
      }
    }}
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose() }}>{children}</dialog>
}
