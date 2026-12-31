import { createContext, useContext, type ReactNode } from 'react'
import { approvalPath } from '../../app-navigation'
import type { Message } from '../../hooks/chat-state'
import { appPath, isGuest } from '../../runtime'

interface InlineApprovals {
  conversationId?: string | null
  ids: string[]
  selected: string | null
  busy: boolean
  decision?: {
    message: Message
    disabled: boolean
    commit: () => void
    discard: () => void
  }
  open?: (workflowId: string) => void
  select?: (workflowId: string) => void
}

export const OpenApproval = createContext<InlineApprovals | undefined>(undefined)

// An archived review is an address, never a new executable action. Use the
// original workflow only. Opening in a new tab must work without client state.
export function ReviewLink({ workflow, conversation, children, fallback = null }: {
  workflow?: string | null
  conversation?: string | null
  children: ReactNode
  fallback?: ReactNode
}) {
  const reviews = useContext(OpenApproval)
  const open = reviews?.open
  if (!open || isGuest() || !workflow || !/^[a-zA-Z0-9_-]{1,160}$/.test(workflow)
    || (conversation && reviews.conversationId && conversation !== reviews.conversationId)) return fallback
  return <a className="link review-link" href={appPath(approvalPath('chat', workflow))}
    onClick={event => {
      if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
      event.preventDefault()
      open(workflow)
    }}>{children}</a>
}
