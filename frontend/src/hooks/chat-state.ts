import type { ConversationBlock, AgentRunSummary, ProcessingState, PendingActionSummary } from '../api/contracts/chat'

export interface Message {
  id: string
  role: 'user' | 'agent' | 'system'
  content: string
  blocks?: ConversationBlock[]
  trace?: AgentRunSummary
  processing?: ProcessingState
  pendingAction?: PendingActionSummary
  pendingActions?: PendingActionSummary[]
  clientRequestId?: string
  requireUserInput?: boolean
  isStreaming?: boolean
}
