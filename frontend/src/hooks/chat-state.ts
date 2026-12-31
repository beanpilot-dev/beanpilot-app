import type { ConversationBlock, AgentRunSummary, ProcessingState, PendingActionSummary, StructuredConversationMessage } from '../api/contracts/chat'

export interface Message {
  id: string
  role: 'user' | 'agent' | 'system'
  content: string
  blocks?: ConversationBlock[]
  trace?: AgentRunSummary
  storedToolRun?: NonNullable<StructuredConversationMessage['stored_tool_run']> & { conversation_id: string }
  processing?: ProcessingState
  pendingAction?: PendingActionSummary
  pendingActions?: PendingActionSummary[]
  /** Unconfirmed SSE references, never displayed or persisted as reviews. */
  reviewCandidates?: Pick<PendingActionSummary, 'id' | 'workflow_id' | 'payload_digest'>[]
  /** Confirmed outcomes for previews in this row, from later snapshot receipts. */
  reviewOutcomes?: Record<string, string>
  /** Receipts whose original preview has left the transcript. */
  receiptLinks?: string[]
  clientRequestId?: string
  /** Optimistic revision text stays in memory until a server transcript arrives. */
  revisionDraft?: boolean
  requireUserInput?: boolean
  isStreaming?: boolean
}
