import type { RefObject } from 'react'

/** The mobile ledger drawer shares its trigger and focus return with the header. */
export interface ContextPanel {
  open: boolean
  setOpen: (open: boolean) => void
  trigger: RefObject<HTMLButtonElement>
}
