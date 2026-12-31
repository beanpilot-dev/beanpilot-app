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
      processing: processing.state === 'waiting_for_review' ? { state: 'working' } : processing,
      isStreaming: !terminal,
      requireUserInput: false,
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
        if (!currentRun || !isRunTerminal(currentRun)) return traced
        const live = findActivePendingActions(chunk.pending_actions, chunk.now)
        return updateChatMessage(traced, agentMessageId, (message) => {
          const expected = message.reviewCandidates
          if (!expected?.length) return message
          // run_status covers every workflow in the conversation. Only the
          // complete, authorized group from this successful run can open.
          const workflow = expected[0].workflow_id
          const group = live.filter(action => workflow
            ? action.workflow_id === workflow : expected.some(item => item.id === action.id))
          const byId = new Map(group.map(action => [action.id, action]))
          const eligible = currentRun.status === 'succeeded' && group.length === expected.length
            && (!currentRun.workflow_id || currentRun.workflow_id === workflow)
            && byId.size === group.length && new Set(expected.map(item => item.id)).size === expected.length
            && expected.every(item => {
              const action = byId.get(item.id)
              return action && item.workflow_id === action.workflow_id && item.payload_digest === action.payload_digest
            })
          const actions = eligible ? expected.map(item => byId.get(item.id)!) : []
          return {
            ...message,
            reviewCandidates: undefined,
            pendingAction: actions[0],
            pendingActions: eligible ? actions : undefined,
            requireUserInput: eligible,
            isStreaming: false,
            processing: eligible ? { state: 'waiting_for_review', ledgerMutationState: 'waiting_for_review' } : undefined,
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
    const candidates = findActivePendingActions(chunk.pending_actions ?? (chunk.pending_action ? [chunk.pending_action] : []), chunk.now)
    return updateAgent((message) => ({
      ...message,
      content: message.content || content,
      reviewCandidates: candidates.map(({ id, workflow_id, payload_digest }) => ({ id, workflow_id, payload_digest })),
      requireUserInput: false,
      isStreaming: true,
    }))
  }

  const terminal = chunk.is_task_complete && !chunk.require_user_input
  const hasContentDelta = isContentDelta(chunk)
  return updateAgent((message) => ({
    ...message,
    content: hasContentDelta ? message.content + chunk.content : chunk.content || message.content,
    requireUserInput: false,
    isStreaming: message.isStreaming && !terminal,
  }), terminal)
}
