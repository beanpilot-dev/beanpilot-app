import type { AgentRunActivity, AgentRunSummary, ChatChunk, ConversationBlock, ConversationHistory, LedgerMutationState, PendingActionSummary, PersistedHistoryMessage, ProcessingState, ProcessingStateName, StructuredConversationMessage } from '../api/contracts/chat'
import type { Message } from './chat-state'

export function generateId(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (crypto.getRandomValues(new Uint8Array(1))[0] & 15) >> (c === 'x' ? 0 : 3)
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16)
  })
}

export function messageContentToString(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object' && 'text' in part) {
          const text = (part as { text?: unknown }).text
          return typeof text === 'string' ? text : ''
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (content == null) return ''
  return String(content)
}

export function blockText(block: ConversationBlock): string {
  if (block.type === 'pending_action_summary') return pendingActionText(block.pending_action) || block.text || ''
  if ('text' in block) return block.text
  return ''
}

export function blocksToText(blocks: ConversationBlock[]): string {
  return blocks.map(blockText).filter(Boolean).join('\n\n')
}

export function activityFromChunk(chunk: ChatChunk): AgentRunActivity | null {
  if (chunk.type !== 'activity' || !chunk.run_id || !chunk.event_id || !chunk.sequence) return null
  return {
    run_id: chunk.run_id,
    event_id: chunk.event_id,
    sequence: chunk.sequence,
    category: chunk.category ?? 'unknown',
    state: chunk.state ?? 'unknown',
    phase: chunk.phase ?? null,
    actor: chunk.actor ?? null,
    task_id: chunk.task_id ?? null,
    visibility: chunk.visibility ?? 'timeline',
    display_key: chunk.display_key ?? null,
    display_args: chunk.display_args ?? {},
    fallback_text: chunk.fallback_text ?? null,
    safe_detail_summary: chunk.safe_detail_summary ?? null,
  }
}

export const PROCESSING_STATES = new Set<ProcessingStateName>([
  'starting',
  'syncing_workspace',
  'validating_ledger',
  'working',
  'waiting_for_review',
  'applying_changes',
  'completed',
  'failed',
])

export const LEDGER_MUTATION_STATES = new Set<LedgerMutationState>([
  'read_only',
  'draft_created',
  'waiting_for_review',
  'applying_changes',
  'committed',
  'reverted_or_failed_safely',
])

export function processingStateFromChunk(chunk: ChatChunk): ProcessingState | null {
  if (chunk.type !== 'processing_state') return null
  const state = chunk.processing_state ?? chunk.state
  if (!PROCESSING_STATES.has(state as ProcessingStateName)) return null
  const ledgerMutationState = LEDGER_MUTATION_STATES.has(chunk.ledger_mutation_state as LedgerMutationState)
    ? chunk.ledger_mutation_state as LedgerMutationState
    : null
  return {
    state: state as ProcessingStateName,
    ledgerMutationState,
    title: chunk.title ?? chunk.label ?? null,
    detail: chunk.detail ?? null,
    summary: chunk.summary ?? chunk.outcome_summary ?? null,
  }
}

export function isTerminalProcessingState(processing: ProcessingState | null): boolean {
  return processing?.state === 'completed' || processing?.state === 'failed' || processing?.state === 'waiting_for_review'
}

export function mergeActivities(existing: AgentRunActivity[] = [], incoming: AgentRunActivity): AgentRunActivity[] {
  const byEvent = new Map(existing.map((activity) => [activity.event_id, activity]))
  byEvent.set(incoming.event_id, { ...byEvent.get(incoming.event_id), ...incoming })
  return Array.from(byEvent.values()).sort((a, b) => a.sequence - b.sequence)
}

export function mergeRunTrace(existing: AgentRunSummary | undefined, activity: AgentRunActivity): AgentRunSummary {
  return {
    id: activity.run_id,
    conversation_id: existing?.conversation_id ?? '',
    triggering_message_id: existing?.triggering_message_id ?? null,
    triggering_action_id: existing?.triggering_action_id ?? null,
    final_assistant_message_id: existing?.final_assistant_message_id ?? null,
    status: existing?.status ?? 'running',
    phase: activity.phase ?? existing?.phase ?? null,
    client_request_id: existing?.client_request_id ?? null,
    request_id: existing?.request_id ?? null,
    context_manifest: existing?.context_manifest ?? {},
    failure_code: existing?.failure_code ?? null,
    failure_message: existing?.failure_message ?? null,
    failure_metadata: existing?.failure_metadata ?? {},
    started_at: existing?.started_at ?? null,
    ended_at: existing?.ended_at ?? null,
    created_at: existing?.created_at ?? new Date().toISOString(),
    updated_at: new Date().toISOString(),
    activities: mergeActivities(existing?.activities, activity),
  }
}

export function isRunActive(run: AgentRunSummary | undefined | null): boolean {
  return run?.status === 'queued' || run?.status === 'running'
}

export function isRunTerminal(run: AgentRunSummary | undefined | null): boolean {
  return !!run && !isRunActive(run)
}

export function pendingActionText(action: PendingActionSummary | null | undefined): string {
  if (!action) return ''
  const display = action.display_summary
  if (typeof display === 'string') return display
  return display?.summary
    ?? display?.description
    ?? action.summary
    ?? action.description
    ?? action.title
    ?? ''
}

export function pendingActionChunkContent(chunk: ChatChunk): string {
  return chunk.content || ''
}

export function pendingActionFromBlock(block: ConversationBlock): PendingActionSummary | null {
  if (block.type === 'pending_action_summary') return block.pending_action
  if ((block.type === 'transaction_preview' || block.type === 'batch_preview') && block.pending_action) {
    return block.pending_action
  }
  return null
}

export function isExecutablePendingAction(action: PendingActionSummary | null | undefined): action is PendingActionSummary {
  if (!action?.id) return false
  const state = action.state ?? 'pending'
  return state === 'pending' || state === 'awaiting_approval' || state === 'active' || state === 'claimed'
}

export function findActivePendingAction(actions: PendingActionSummary[] = []): PendingActionSummary | null {
  return actions.find(isExecutablePendingAction) ?? null
}

export function findActivePendingActions(actions: PendingActionSummary[] = []): PendingActionSummary[] {
  return actions.filter(isExecutablePendingAction)
}

export function findMessagePendingActions(
  item: StructuredConversationMessage,
  activePendingActions: PendingActionSummary[],
  pendingActions: PendingActionSummary[],
): PendingActionSummary[] {
  const actionById = new Map(pendingActions.filter(isExecutablePendingAction).map((action) => [action.id, action]))
  const actions: PendingActionSummary[] = []
  for (const block of item.blocks) {
    const blockAction = pendingActionFromBlock(block)
    if (isExecutablePendingAction(blockAction)) {
      const listedAction = actionById.get(blockAction.id)
      if (listedAction && !actions.some((action) => action.id === listedAction.id)) actions.push(listedAction)
    }
    if ((block.type === 'transaction_preview' || block.type === 'batch_preview') && block.pending_action_id) {
      const listedAction = actionById.get(block.pending_action_id)
      if (listedAction && !actions.some((action) => action.id === listedAction.id)) actions.push(listedAction)
    }
  }
  if (actions.length > 0) return actions
  return activePendingActions.filter((action) => {
    const targetsMessage = action.target_message_id === item.id
    const targetsBlock = item.blocks.some((block) => action.target_block_id === block.id)
    return targetsMessage || targetsBlock
  })
}

export function recoveredActiveProcessingState(): ProcessingState {
  return { state: 'working', ledgerMutationState: 'read_only' }
}

export function mapPersistedMessages(
  conversationId: string,
  messages: PersistedHistoryMessage[],
  requiresUserInput: boolean,
  activePendingAction?: PendingActionSummary | null,
  activePendingActions: PendingActionSummary[] = activePendingAction ? [activePendingAction] : [],
): Message[] {
  const mapped = messages.reduce<Message[]>((acc, item: PersistedHistoryMessage, index) => {
    const role = item.role === 'human' ? 'user' : item.role === 'ai' ? 'assistant' : item.role
    if (role !== 'user' && role !== 'assistant') return acc
    const uiRole: Message['role'] = role === 'user' ? 'user' : 'agent'
    acc.push({
      id: `${conversationId}-${index}`,
      role: uiRole,
      content: messageContentToString(item.content),
    })
    return acc
  }, [])

  if (requiresUserInput) {
    for (let i = mapped.length - 1; i >= 0; i -= 1) {
      if (mapped[i].role === 'agent') {
        mapped[i] = {
          ...mapped[i],
          pendingAction: activePendingAction ?? undefined,
          pendingActions: activePendingActions.length > 0 ? activePendingActions : undefined,
          requireUserInput: true,
          processing: { state: 'waiting_for_review', ledgerMutationState: 'waiting_for_review' },
          isStreaming: false,
        }
        break
      }
    }
  }

  return mapped
}

export function mapStructuredMessages(
  conversationId: string,
  messages: StructuredConversationMessage[],
  requiresUserInput: boolean,
  runs: AgentRunSummary[] = [],
  pendingActions: PendingActionSummary[] = [],
  activePendingAction: PendingActionSummary | null = findActivePendingAction(pendingActions),
): Message[] {
  const runByFinalMessage = new Map(
    runs
      .filter((run) => run.final_assistant_message_id)
      .map((run) => [run.final_assistant_message_id, run]),
  )
  const activeRun = runs.find(isRunActive)
  const activePendingActions = findActivePendingActions(pendingActions)

  const mapped = messages.reduce<Message[]>((acc, item) => {
    if (item.source === 'onboarding_welcome_prompt') return acc
    if (item.role !== 'user' && item.role !== 'assistant' && !isTimelineSystemMessage(item)) return acc
    const uiRole: Message['role'] = item.role === 'system' ? 'system' : item.role === 'user' ? 'user' : 'agent'
    const messagePendingActions = uiRole === 'agent' ? findMessagePendingActions(item, activePendingActions, pendingActions) : []
    const pendingAction = messagePendingActions[0]
    acc.push({
      id: item.id || `${conversationId}-${item.sequence}`,
      role: uiRole,
      content: item.content ?? blocksToText(item.blocks),
      blocks: item.blocks,
      trace: runByFinalMessage.get(item.id),
      pendingAction: pendingAction ?? undefined,
      pendingActions: messagePendingActions.length > 0 ? messagePendingActions : undefined,
    })
    return acc
  }, [])

  // The action can be durable before this run has an assistant row. Never
  // attach it (or the new trace) to an earlier turn while the snapshot is pending.
  if (activeRun && mapped[mapped.length - 1]?.id === activeRun.triggering_message_id) {
    const review = requiresUserInput && activeRun.workflow_id
      ? activePendingActions.filter((action) => action.workflow_id === activeRun.workflow_id)
      : []
    const waiting = review.length > 0
    mapped.push({
      id: `run-${activeRun.id}`,
      role: 'agent',
      content: '',
      trace: activeRun,
      clientRequestId: activeRun.client_request_id ?? undefined,
      processing: waiting
        ? { state: 'waiting_for_review', ledgerMutationState: 'waiting_for_review' }
        : recoveredActiveProcessingState(),
      pendingAction: review[0],
      pendingActions: waiting ? review : undefined,
      requireUserInput: waiting,
      isStreaming: !waiting,
    })
    return mapped
  }

  if (requiresUserInput) {
    for (let i = mapped.length - 1; i >= 0; i -= 1) {
      if (mapped[i].role === 'agent') {
        mapped[i] = {
          ...mapped[i],
          pendingAction: mapped[i].pendingAction ?? activePendingAction ?? undefined,
          pendingActions: mapped[i].pendingActions ?? (activePendingActions.length > 0 ? activePendingActions : undefined),
          requireUserInput: true,
          processing: { state: 'waiting_for_review', ledgerMutationState: 'waiting_for_review' },
          isStreaming: false,
        }
        break
      }
    }
  }

  if (activeRun) {
    for (let i = mapped.length - 1; i >= 0; i -= 1) {
      if (mapped[i].role === 'agent') {
        const canShowActive = !mapped[i].content && !mapped[i].blocks?.length
        mapped[i] = {
          ...mapped[i],
          trace: activeRun,
          processing: canShowActive ? recoveredActiveProcessingState() : mapped[i].processing,
          isStreaming: canShowActive,
        }
        return mapped
      }
    }
    mapped.push({
      id: `run-${activeRun.id}`,
      role: 'agent',
      content: '',
      trace: activeRun,
      processing: recoveredActiveProcessingState(),
      clientRequestId: activeRun.client_request_id ?? undefined,
      isStreaming: true,
    })
  }

  return mapped
}

export function mapHistoryMessages(history: ConversationHistory): Message[] {
  return mapChatSnapshot(history.conversation.id, history, history.requires_user_input)
}

type ChatSnapshot = Pick<ConversationHistory,
  'structured_messages' | 'pending_actions' | 'active_pending_action' | 'agent_runs'
> & { messages?: PersistedHistoryMessage[] }

export function mapChatSnapshot(
  conversationId: string,
  history: ChatSnapshot,
  requiresUserInput: boolean,
): Message[] {
  if (history.structured_messages?.length) {
    return mapStructuredMessages(
      conversationId,
      history.structured_messages,
      requiresUserInput,
      history.agent_runs ?? [],
      history.pending_actions ?? [],
      history.active_pending_action ?? findActivePendingAction(history.pending_actions),
    )
  }
  return mapPersistedMessages(
    conversationId,
    history.messages ?? [],
    requiresUserInput,
    history.active_pending_action ?? findActivePendingAction(history.pending_actions),
    findActivePendingActions(history.pending_actions),
  )
}

export function isTimelineSystemMessage(item: StructuredConversationMessage): boolean {
  return item.role === 'system' && item.blocks.some((block) => block.type === 'ui_action')
}

export function mergeWithOptimisticMessages(
  mapped: Message[],
  current: Message[],
  clientRequestId: string | null | undefined,
): Message[] {
  if (!clientRequestId || mapped.some((message) => message.clientRequestId === clientRequestId)) return mapped
  const optimistic = current.filter((message) => message.clientRequestId === clientRequestId)
  if (optimistic.length === 0) return mapped
  const result = [...mapped]
  const optimisticUser = optimistic.find((message) => message.role === 'user')
  const optimisticAgent = optimistic.find((message) => message.role === 'agent')
  const hasAuthoritativeAgentResult = result.some((message) =>
    message.role === 'agent' &&
    Boolean(
      message.blocks?.length ||
      message.pendingAction ||
      message.pendingActions?.length ||
      message.content.trim(),
    ),
  )
  const persistedUserIndex = optimisticUser
    ? result.findIndex((message) => message.role === 'user' && message.content === optimisticUser.content)
    : -1
  const hasPersistedAssistantAfterUser = persistedUserIndex >= 0
    && result.slice(persistedUserIndex + 1).some((message) => message.role === 'agent')
  if (optimisticUser && persistedUserIndex < 0 && !hasAuthoritativeAgentResult) {
    result.push(optimisticUser)
  }
  if (
    optimisticAgent
    && !hasAuthoritativeAgentResult
    && !hasPersistedAssistantAfterUser
    && !result.some((message) => message.role === 'agent' && message.clientRequestId === clientRequestId)
  ) {
    result.push(optimisticAgent)
  }
  return result
}

export function attachRunsToMessages(messages: Message[], runs: AgentRunSummary[]): Message[] {
  if (runs.length === 0) return messages
  const runByFinalMessage = new Map(
    runs
      .filter((run) => run.final_assistant_message_id)
      .map((run) => [run.final_assistant_message_id, run]),
  )
  const activeRun = runs.find(isRunActive)
  const terminalRun = runs.find(isRunTerminal)
  let lastAgentIndex = -1
  messages.forEach((item, index) => {
    if (item.role === 'agent') lastAgentIndex = index
  })
  return messages.map((message, index) => {
    const completedTrace = runByFinalMessage.get(message.id)
    const isLastAgent = message.role === 'agent' && index === lastAgentIndex
    if (completedTrace) return { ...message, trace: completedTrace, isStreaming: isRunActive(completedTrace) }
    if (isLastAgent && message.clientRequestId) {
      const matched = runs.find((run) => run.client_request_id === message.clientRequestId)
      if (!matched) return message
      if (isRunTerminal(matched)) return { ...message, trace: matched, isStreaming: false }
    }
    if (activeRun && isLastAgent) {
      const canShowActive = !message.content && !message.blocks?.length
      return {
        ...message,
        trace: activeRun,
        processing: canShowActive ? recoveredActiveProcessingState() : message.processing,
        isStreaming: canShowActive,
      }
    }
    if (terminalRun && isLastAgent) return { ...message, trace: terminalRun, isStreaming: false }
    return message
  })
    .concat(activeRun && lastAgentIndex === -1 ? [{
      id: `run-${activeRun.id}`,
      role: 'agent',
      content: '',
      trace: activeRun,
      processing: recoveredActiveProcessingState(),
      clientRequestId: activeRun.client_request_id ?? undefined,
      isStreaming: true,
    }] : [])
}
