import type { ChatChunk } from '../api/contracts/chat'
import type { Message } from './chat-state'
import {
  activityFromChunk,
  attachRunsToMessages,
  findActivePendingActions,
  isRunActive,
  isRunTerminal,
  isTerminalProcessingState,
  mergeRunTrace,
  pendingActionChunkContent,
  processingStateFromChunk,
} from './chat-utils'

interface StreamUpdate {
  updateMessages: (messages: Message[]) => Message[]
  stopStreaming: boolean
}

export function isContentDelta(chunk: ChatChunk): boolean {
  return !chunk.type && !chunk.is_task_complete && !chunk.require_user_input && !!chunk.content
}

// The streaming reply is normally the last message. Preserve every other row's
// identity and fall back to an id lookup if a snapshot reordered the timeline.
export function updateChatMessage(messages: Message[], id: string, change: (message: Message) => Message): Message[] {
  const last = messages.length - 1
  const index = messages[last]?.id === id ? last : messages.findIndex((message) => message.id === id)
  if (index < 0) return messages
  const updated = change(messages[index])
  if (updated === messages[index]) return messages
  const next = messages.slice()
  next[index] = updated
  return next
}

export function chatStreamUpdate(
  chunk: ChatChunk,
  agentMessageId: string,
  clientRequestId: string,
): StreamUpdate | null {
  function updateAgent(change: (message: Message) => Message, stopStreaming = false): StreamUpdate {
    return {
      updateMessages: (messages) => updateChatMessage(messages, agentMessageId, change),
      stopStreaming,
    }
  }

  if (chunk.type === 'activity') {
    const activity = activityFromChunk(chunk)
    if (!activity) return null
    return updateAgent((message) => ({
      ...message,
      trace: mergeRunTrace(message.trace, activity),
    }))
  }

  if (chunk.type === 'processing_state') {
    const processing = processingStateFromChunk(chunk)
    if (!processing) return null
    const terminal = isTerminalProcessingState(processing)
    return updateAgent((message) => ({
      ...message,
      processing,
      isStreaming: !terminal,
      requireUserInput: processing.state === 'waiting_for_review' || message.requireUserInput,
    }), terminal)
  }

  if (chunk.type === 'run_status') {
    const runs = chunk.agent_runs?.length
      ? chunk.agent_runs
      : chunk.run && isRunTerminal(chunk.run) ? [chunk.run] : []
    if (!runs.length) return null
    const currentRun = runs.find((run) => run.client_request_id === clientRequestId)
    return {
      updateMessages: (messages) => {
        const traced = attachRunsToMessages(messages, runs)
        if (!isRunTerminal(currentRun) || !chunk.pending_actions) return traced
        const live = new Set(findActivePendingActions(chunk.pending_actions).map((action) => action.id))
        return updateChatMessage(traced, agentMessageId, (message) => {
          const shown = message.pendingActions ?? (message.pendingAction ? [message.pendingAction] : [])
          if (!shown.length || shown.every((action) => live.has(action.id))) return message
          // A concurrent resolution invalidates the whole optimistic group.
          // Only authenticated history may restore a different set of cards.
          return {
            ...message,
            pendingAction: undefined,
            pendingActions: undefined,
            requireUserInput: false,
            processing: message.processing?.state === 'waiting_for_review' ? undefined : message.processing,
          }
        })
      },
      stopStreaming: isRunTerminal(currentRun) || (!runs.some(isRunActive) && runs.some(isRunTerminal)),
    }
  }

  if (
    (chunk.type === 'approval_required' || chunk.type === 'awaiting_approval' || chunk.type === 'pending_action')
    && (chunk.pending_action || chunk.pending_actions?.length)
  ) {
    const content = pendingActionChunkContent(chunk)
    const activeActions = findActivePendingActions(chunk.pending_actions ?? (chunk.pending_action ? [chunk.pending_action] : []))
    return updateAgent((message) => ({
      ...message,
      content: message.content || content,
      pendingAction: activeActions[0] ?? chunk.pending_action,
      pendingActions: activeActions.length > 0 ? activeActions : undefined,
      requireUserInput: true,
      processing: { state: 'waiting_for_review', ledgerMutationState: 'waiting_for_review' },
      isStreaming: false,
    }), true)
  }

  const terminal = chunk.is_task_complete || chunk.require_user_input
  const hasContentDelta = isContentDelta(chunk)
  return updateAgent((message) => ({
    ...message,
    content: hasContentDelta ? message.content + chunk.content : chunk.content || message.content,
    requireUserInput: chunk.require_user_input,
    isStreaming: message.isStreaming && !terminal,
  }), terminal)
}
