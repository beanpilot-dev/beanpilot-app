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
  return processing?.state === 'completed' || processing?.state === 'failed'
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

// A historical block is a reference. Only the authenticated live action
// grants a preview, including when a delta response reuses an older prefix.
export function transcriptBlock(block: ConversationBlock): ConversationBlock {
  const action = pendingActionFromBlock(block)
  if (!action) return block
  const { id, workflow_id, state, created_at, resolved_at } = action
  const reference = { id, workflow_id, state, created_at, resolved_at }
  if (block.type === 'pending_action_summary') {
    return { ...block, pending_action: reference, text: isPreviewState(action) ? null : block.text }
  }
  if (block.type === 'batch_preview' || block.type === 'transaction_preview') {
    return { ...block, pending_action: reference, text: isPreviewState(action) ? '' : block.text }
  }
  return block
}

export function isExecutablePendingAction(action: PendingActionSummary | null | undefined): action is PendingActionSummary {
  if (!action?.id || !isPreviewState(action)) return false
  return reviewDeadline(action) > Date.now()
}

export function reviewDeadline(action: PendingActionSummary) {
  return action.localDeadline ?? (action.expires_at ? Date.parse(action.expires_at) : Infinity)
}

export function isPreviewState(action: PendingActionSummary): boolean {
  const state = action.state ?? 'pending'
  return state === 'pending' || state === 'awaiting_approval' || state === 'active'
}

export function findActivePendingAction(actions: PendingActionSummary[] = []): PendingActionSummary | null {
  return findActivePendingActions(actions)[0] ?? null
}

export function findActivePendingActions(actions: PendingActionSummary[] = [], now?: string): PendingActionSummary[] {
  // An old batch must never shrink into an apparently independent single
  // approval because a member expired while this response was in flight.
  const unavailable = new Set<string>()
  const offset = now ? Date.parse(now) - Date.now() : 0
  const live = actions.map(action => now && action.expires_at
    ? { ...action, localDeadline: Date.parse(action.expires_at) - offset } : action).filter(action => {
    const workflow = action.workflow_id
    if (isExecutablePendingAction(action)) return true
    if (workflow) unavailable.add(workflow)
    return false
  })
  return unavailable.size ? live.filter(action => !action.workflow_id || !unavailable.has(action.workflow_id)) : live
}

function findMessagePendingActions(
  item: StructuredConversationMessage,
  activePendingActions: PendingActionSummary[],
  actionById: Map<string, PendingActionSummary>,
): PendingActionSummary[] {
  if (!actionById.size) return []
  const actions: PendingActionSummary[] = []
  for (const block of item.blocks) {
    const blockAction = pendingActionFromBlock(block)
    // Historical blocks are references, not authority. Their original
    // timestamps are not adjusted for the current browser's clock.
    if (blockAction && isPreviewState(blockAction)) {
      const listedAction = actionById.get(blockAction.id)
      if (listedAction && !actions.some((action) => action.id === listedAction.id)) actions.push(listedAction)
    }
    if ((block.type === 'transaction_preview' || block.type === 'batch_preview') && block.pending_action_id) {
      const listedAction = actionById.get(block.pending_action_id)
      if (listedAction && !actions.some((action) => action.id === listedAction.id)) actions.push(listedAction)
    }
  }
  const matched = actions.length ? actions : activePendingActions.filter((action) => {
    const targetsMessage = action.target_message_id === item.id
    const targetsBlock = item.blocks.some((block) => action.target_block_id === block.id)
    return targetsMessage || targetsBlock
  })
  const workflow = matched[0]?.workflow_id
  if (workflow && (matched.some(action => action.workflow_id !== workflow)
    || matched.length !== activePendingActions.filter(action => action.workflow_id === workflow).length)) return []
  return matched
}

export function recoveredActiveProcessingState(): ProcessingState {
  // A running history row does not describe the ledger mutation state.
  return { state: 'working' }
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
  const activePendingActions = findActivePendingActions(pendingActions.length
    ? pendingActions : activePendingAction ? [activePendingAction] : [])
    .filter(action => !activeRun?.workflow_id || activeRun.workflow_id !== action.workflow_id)
  const actionById = new Map(activePendingActions.map(action => [action.id, action]))
  // A decision and a terminal receipt are separate rows. Only the latter
  // tells us what happened to the review section in the original response.
  const outcomes = new Map<string, string>()
  for (const item of messages) {
    if (item.role !== 'assistant') continue
    for (const block of item.blocks) {
      if (block.type !== 'pending_action_summary') continue
      const { id, state } = block.pending_action
      if (state && !isPreviewState(block.pending_action)) outcomes.set(id, state)
    }
  }

  const linkedReviews = new Set<string>()
  const mapped = messages.reduce<Message[]>((acc, item) => {
    if (item.source === 'onboarding_welcome_prompt') return acc
    if (item.role !== 'user' && item.role !== 'assistant' && !isTimelineSystemMessage(item)) return acc
    const uiRole: Message['role'] = item.role === 'system' ? 'system' : item.role === 'user' ? 'user' : 'agent'
    const messagePendingActions = uiRole === 'agent' ? findMessagePendingActions(item, activePendingActions, actionById) : []
    const pendingAction = messagePendingActions[0]
    const blocks = item.blocks.map(transcriptBlock)
    let reviewOutcomes: Message['reviewOutcomes']
    let receiptLinks: string[] | undefined
    for (const block of item.blocks) {
      const action = pendingActionFromBlock(block)
      if (!action) continue
      const workflow = action.workflow_id
      if (!isPreviewState(action)) {
        if (workflow && !linkedReviews.has(workflow) && uiRole === 'agent'
          && (action.state === 'applied' || action.state === 'confirmed')) {
          (receiptLinks ??= []).push(action.id)
          linkedReviews.add(workflow)
        }
        continue
      }
      const outcome = outcomes.get(action.id)
      if (outcome) (reviewOutcomes ??= {})[action.id] = outcome
      if (workflow && (outcome === 'applied' || outcome === 'confirmed')) linkedReviews.add(workflow)
    }
    acc.push({
      id: item.id || `${conversationId}-${item.sequence}`,
      role: uiRole,
      content: item.content ?? blocksToText(blocks),
      blocks,
      reviewOutcomes,
      ...(receiptLinks && { receiptLinks }),
      trace: runByFinalMessage.get(item.id),
      ...(item.stored_tool_run && uiRole === 'agent' && item.conversation_id === conversationId
        && !runByFinalMessage.has(item.id)
        && { storedToolRun: { ...item.stored_tool_run, conversation_id: conversationId } }),
      pendingAction: pendingAction ?? undefined,
      pendingActions: messagePendingActions.length > 0 ? messagePendingActions : undefined,
      // Each live workflow owns its own review section. Which one the
      // composer targets is a separate choice, never the last row's job.
      ...(requiresUserInput && pendingAction ? {
        requireUserInput: true, isStreaming: false,
        processing: { state: 'waiting_for_review', ledgerMutationState: 'waiting_for_review' } as const,
      } : {}),
    })
    return acc
  }, [])

  // The action can be durable before this run has an assistant row. Never
  // attach it (or the new trace) to an earlier turn while the snapshot is pending.
  const linked = activeRun && mapped.some(message => message.id === activeRun.final_assistant_message_id
    || (!!activeRun.workflow_id && message.pendingAction?.workflow_id === activeRun.workflow_id))
  if (activeRun && !linked && (activeRun.triggering_action_id || mapped[mapped.length - 1]?.id === activeRun.triggering_message_id)) {
    mapped.push({
      id: `run-${activeRun.id}`,
      role: 'agent',
      content: '',
      trace: activeRun,
      clientRequestId: activeRun.client_request_id ?? undefined,
      processing: activeRun.triggering_action_id ? { state: 'working', title: 'POST_APPROVAL_RUNNING' } : recoveredActiveProcessingState(),
      isStreaming: true,
    })
    return mapped
  }

  if (activeRun && !linked) {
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
  'structured_messages' | 'pending_actions' | 'active_pending_action' | 'agent_runs' | 'now'
> & { messages?: PersistedHistoryMessage[] }

export function hasStoredToolDetail(row: AgentRunActivity, run: string | undefined) {
  const start = row.display_args?.detail_start_sequence
  return row.run_id === run && row.category === 'tool' && row.visibility !== 'internal'
    && (row.state === 'failed' || row.state === 'completed')
    && typeof start === 'number' && Number.isSafeInteger(start) && start > 0 && start < row.sequence
}

// Approval and SSE snapshots only include recent runs. Keep previously
// authorized locators on the same assistant row. A full history GET replaces
// them, and the private endpoint rechecks access before returning any data.
function withToolRunLocators(
  conversationId: string, rows: StructuredConversationMessage[], previous: readonly Message[],
) {
  if (!previous.length) return rows
  const known = new Map<string, NonNullable<Message['storedToolRun']>>()
  for (const { id, role, storedToolRun, trace } of previous) {
    if (role !== 'agent') continue
    if (storedToolRun?.conversation_id === conversationId) known.set(id, storedToolRun)
    if (trace?.conversation_id === conversationId && trace.final_assistant_message_id === id
      && (trace.status === 'succeeded' || trace.status === 'failed')
      && trace.activities?.some(item => hasStoredToolDetail(item, trace.id))) {
      known.set(id, { id: trace.id, conversation_id: conversationId, status: trace.status, workflow_id: trace.workflow_id ?? null })
    }
  }
  if (!known.size) return rows
  return rows.map(row => {
    if (row.stored_tool_run || row.role !== 'assistant' || row.conversation_id !== conversationId) return row
    const stored = known.get(row.id)
    return stored ? { ...row, stored_tool_run: stored } : row
  })
}

export function mapChatSnapshot(
  conversationId: string,
  history: ChatSnapshot,
  requiresUserInput: boolean,
  previous: readonly Message[] = [],
): Message[] {
  const live = findActivePendingActions(history.pending_actions?.length ? history.pending_actions
    : history.active_pending_action ? [history.active_pending_action] : [], history.now)
  const first = live.find(action => action.id === history.active_pending_action?.id) ?? live[0] ?? null
  const mapped = history.structured_messages?.length
    ? mapStructuredMessages(
      conversationId,
      withToolRunLocators(conversationId, history.structured_messages, previous),
      requiresUserInput,
      history.agent_runs ?? [],
      live,
      first,
    )
    : mapPersistedMessages(
      conversationId,
      history.messages ?? [],
      requiresUserInput && !!first,
      first,
      live,
    )
  // Follow-ups have a receipt as their trigger and may have no assistant row.
  // Keep the publication result visible, without inventing a user turn.
  for (const run of history.agent_runs ?? []) {
    if (!run.triggering_action_id) continue
    if (isRunActive(run) && !history.structured_messages?.length) {
      mapped.push({ id: `run-${run.id}`, role: 'agent', content: '', trace: run, isStreaming: true,
        processing: { state: 'working', title: 'POST_APPROVAL_RUNNING' } })
    }
    if (run.failure_code !== 'POST_APPROVAL_PAUSED' && run.failure_code !== 'POST_APPROVAL_FAILED') continue
    const processing: ProcessingState = { state: 'failed', title: run.failure_code }
    const message = mapped.find(row => row.id === run.final_assistant_message_id)
    if (message) {
      message.processing = processing
      continue
    }
    const receipt = mapped.findIndex(row => row.blocks?.some(block =>
      block.type === 'pending_action_summary' && block.pending_action.id === run.triggering_action_id
      && (block.pending_action.state === 'applied' || block.pending_action.state === 'confirmed')))
    mapped.splice(receipt < 0 ? mapped.length : receipt + 1, 0,
      { id: `run-${run.id}`, role: 'agent', content: '', trace: run, processing })
  }
  return mapped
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
