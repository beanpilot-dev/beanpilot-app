import { asGuideChange, type GuideClient, type GuideEvent } from '../api/guide'
import type { Message } from './chat-state'
export type { Message } from './chat-state'
import { type SetStateAction, useCallback, useEffect, useRef, useState } from 'react'
import { useChatHydration } from './useChatHydration'
import type { ChatDrafts } from './useChatDrafts'
import { dispatchRefused, isPublishing } from './chat-publications'
import { useApprovalActivity } from './useApprovalActivity'
import type { ChatChunk, Conversation, ConversationHistory, PendingActionResolutionResponse } from '../api/contracts/chat'
import { confirmPendingAction, confirmWorkflowPendingActions, discardPendingAction, discardWorkflowPendingActions, requestPendingActionChanges, requestWorkflowPendingActionChanges } from '../api/pending-actions'
import { ModelError, modelError, modelFailure, type ModelSelection } from '../api/models'
import { ChatPreflightError, isBindingConflict, streamChat } from '../api/chat'
import { triggerCacheWarmup } from '../api/cache-warmup'
import {
  generateId,
  isExecutablePendingAction,
  isRunActive,
  mapChatSnapshot,
  mergeWithOptimisticMessages,
  pendingActionText,
  processingStateFromChunk,
  reviewDeadline,
} from './chat-utils'
import {
  clearPendingRequest,
  createStreamCache,
  loadMessages,
  cachedRecovery,
  savePendingRequest,
  saveMessages,
  withdrawCachedRequest,
} from './useChatCache'
import { t } from '../i18n'
import { ownsChatStream } from './chat-stream-ownership'
import { createChatStreamBuffer } from './chat-stream-buffer'
import { createToolFeed } from './chat-tool-details'
import { chatStreamUpdate, updateChatMessage } from './chat-stream-updates'

interface UseChatOptions {
  drafts?: ChatDrafts
  canSend?: boolean
  reviewTarget?: string
  visible?: boolean
  modelChoice?: ModelSelection
  guideClient?: GuideClient
  onGuideReview?: (id: string | null, event: GuideEvent, requestId: string) => void
  onHistory?: (history: ConversationHistory) => void
  onGuideConflict?: () => void
  onModelError?: (message: string) => void
  onRejected?: (notice?: string) => void
  onConversationCreated?: (conversation: Conversation) => void
  onConversationUpdated?: (conversation: Conversation) => void
}

function withoutReview(message: Message): Message {
  return { ...message, requireUserInput: false, pendingAction: undefined, pendingActions: undefined,
    processing: message.processing?.state === 'applying_changes' ? message.processing : undefined }
}

function inlineReviews(messages: Message[], tracked?: Set<string>) {
  const rows = new Map<string, Message>()
  let nextExpiry = Infinity
  let visible = messages
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'agent' || !message.requireUserInput) continue
    const actions = message.pendingActions ?? (message.pendingAction ? [message.pendingAction] : [])
    if (!actions.length) continue
    const id = actions[0].workflow_id ?? actions[0].id
    // Keep an expired group scheduled for removal even if another render
    // beats the timer. A separate workflow may still be publishing.
    if (!tracked?.has(id)) {
      for (const action of actions) {
        const deadline = reviewDeadline(action)
        nextExpiry = Math.min(nextExpiry, Number.isNaN(deadline) ? 0 : deadline)
      }
    }
    if (tracked?.has(id) || !actions.every(isExecutablePendingAction)) {
      if (visible === messages) visible = messages.slice()
      visible[index] = withoutReview(message)
      continue
    }
    if (message.isStreaming) continue
    if (actions.length > 1 && !actions.every(action => action.workflow_id === id)) continue
    rows.set(id, message)
  }
  return { rows, nextExpiry, visible }
}

export function useChat(conversationId: string | null, options: UseChatOptions = {}) {
  const [toolFeed] = useState(createToolFeed)
  useEffect(() => () => toolFeed.clear(), [toolFeed])
  const [activeConversationId, setActiveConversationId] = useState<string | null>(conversationId)
  const [messages, setRenderedMessages] = useState<Message[]>(() => conversationId ? loadMessages(conversationId) : [])
  const [streaming, setIsStreaming] = useState(false)
  const bufferRef = useRef<ReturnType<typeof createChatStreamBuffer> | null>(null)
  const createdRef = useRef(options.onConversationCreated)
  const updatedRef = useRef(options.onConversationUpdated)
  const canSendRef = useRef(options.canSend !== false)
  const choice = options.modelChoice ?? options.guideClient?.choice
  const destination = JSON.stringify([choice?.id, choice?.revision, options.guideClient?.binding])
  const currentDestination = useRef(destination)
  const preserveMessagesForCreatedId = useRef<string | null>(null)
  const activeConversationIdRef = useRef<string | null>(conversationId)
  const messagesRef = useRef(messages)
  const activeStreamRef = useRef<{ convId: string | null; expectedMessageCount: number; clientRequestId: string } | null>(null)
  const approvalRef = useRef<string | null>(null)
  const mountedRef = useRef(true)

  // React can batch state updates past pagehide. Keep the latest immutable
  // snapshot available synchronously to terminal events and cache flushes.
  const setMessages = useCallback((action: SetStateAction<Message[]>) => {
    const next = typeof action === 'function' ? action(messagesRef.current) : action
    if (next === messagesRef.current) return
    messagesRef.current = next
    setRenderedMessages(next)
    bufferRef.current?.scheduleSave()
  }, [])

  useEffect(() => {
    mountedRef.current = true
    const flush = () => bufferRef.current?.flush()
    const onVisibilityChange = () => { if (document.hidden) flush() }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      flush()
      bufferRef.current = null
      mountedRef.current = false
      activeStreamRef.current = null
      approvalRef.current = null
      preserveMessagesForCreatedId.current = null
    }
  }, [])

  const applyHistoryLikeResponse = useCallback((response: PendingActionResolutionResponse): boolean => {
    const convId = response.conversation?.id ?? activeConversationIdRef.current
    if (!convId || convId !== activeConversationIdRef.current
      || !(response.messages || response.structured_messages?.length)) return false
    const mapped = mapChatSnapshot(convId, response, response.requires_user_input ?? false, messagesRef.current)
    setMessages(mapped)
    saveMessages(convId, mapped, response.last_client_request_id)
    if (response.last_client_request_id) clearPendingRequest(convId, response.last_client_request_id)
    return true
  }, [setMessages])

  useEffect(() => {
    createdRef.current = options.onConversationCreated
    updatedRef.current = options.onConversationUpdated
    canSendRef.current = options.canSend !== false && options.visible !== false
    currentDestination.current = destination
  }, [options.onConversationCreated, options.onConversationUpdated, options.canSend, options.visible, destination])

  const onHistory = useCallback((history: ConversationHistory) => {
    const id = history.conversation.id
    options.drafts?.accepted(id, history.last_client_request_id)
    for (const run of history.agent_runs ?? []) {
      if (run.conversation_id === id) options.drafts?.accepted(id, run.client_request_id)
    }
    options.onHistory?.(history)
  }, [options.drafts, options.onHistory])

  const { hydrateFromServer, invalidateHydration, publications, observePublications, trackUnconfirmed } = useChatHydration({
    onHistory,
    conversationId,
    setMessages,
    activeConversationIdRef,
    messagesRef,
    activeStreamRef,
    preserveMessagesForCreatedId,
  })

  // Reload when switching conversations
  useEffect(() => {
    if (conversationId && preserveMessagesForCreatedId.current === conversationId) {
      // Messages are being populated by the streaming path — don't overwrite with empty cache
      preserveMessagesForCreatedId.current = null
      return
    }
    bufferRef.current?.flush()
    toolFeed.clear()
    bufferRef.current = null
    activeStreamRef.current = null
    approvalRef.current = null
    activeConversationIdRef.current = conversationId
    setActiveConversationId(conversationId)
    setIsStreaming(false)
    setMessages(conversationId ? loadMessages(conversationId) : [])
  }, [conversationId, setMessages, toolFeed])

  // The user may already be back in the conversation in a fresh view. Stop
  // polling for a turn which the server definitively refused, even if its
  // optimistic row was loaded before the old response arrived.
  useEffect(() => options.drafts?.subscribeRefusals((id, request) => {
    if (activeConversationIdRef.current !== id) return
    setMessages(rows => rows.filter(row => row.clientRequestId !== request))
    if (!activeStreamRef.current && !approvalRef.current) {
      void hydrateFromServer(id, cachedRecovery(id)).catch(() => {})
    }
  }), [options.drafts, hydrateFromServer, setMessages])

  const tracked = publications.length ? new Set(publications.map(item => item.workflow_id)) : undefined
  const { rows, nextExpiry, visible: visibleMessages } = inlineReviews(messages, tracked)
  const reviewIds = Array.from(rows.keys())
  // Only an unambiguous single review can be selected automatically. Pin
  // that identity until a deliberate choice or a new conversation turn.
  // If two reviews become one, never silently move the buttons to the survivor.
  const remembered = useRef<{ conversation: string | null; id: string | null }>()
  const previous = remembered.current?.conversation === activeConversationId ? remembered.current.id : undefined
  const target = options.reviewTarget ?? (reviewIds.length === 1 && previous === undefined ? reviewIds[0] : previous)
  const pendingProposal = target && (options.reviewTarget !== undefined || reviewIds.length === 1)
    ? rows.get(target) : undefined
  const pendingProposals = pendingProposal?.pendingActions ?? (pendingProposal?.pendingAction ? [pendingProposal.pendingAction] : [])
  const primaryPendingProposal = pendingProposals[0] ?? null
  const pendingWorkflowId = pendingProposals.length > 1 && pendingProposals.every((action) => action.workflow_id && action.workflow_id === pendingProposals[0]?.workflow_id)
    ? pendingProposals[0]?.workflow_id ?? null
    : null
  const reviewId = primaryPendingProposal?.workflow_id ?? primaryPendingProposal?.id ?? null
  const selection = useRef(reviewId)
  useEffect(() => {
    selection.current = reviewId
    if (options.reviewTarget !== undefined || reviewIds.length) {
      remembered.current = { conversation: activeConversationId, id: options.reviewTarget ?? (reviewIds.length > 1 ? null : target ?? null) }
    }
  }, [activeConversationId, options.reviewTarget, reviewId, reviewIds.length, target])
  const { activity, busy } = useApprovalActivity('chat', reviewId)
  const last = messages[messages.length - 1]
  const resuming = !!last?.trace?.triggering_action_id && isRunActive(last.trace) && !!last.isStreaming
  const isStreaming = streaming || busy || resuming || publications.some(isPublishing)
  const previousPublications = useRef(publications)
  useEffect(() => {
    const finished = previousPublications.current.find(previous =>
      previous.state !== 'reconciliation_required' && !publications.some(current =>
        current.workflow_id === previous.workflow_id && current.state !== 'reconciliation_required'))
    previousPublications.current = publications
    if (finished) activity.notify({ source: 'chat', id: finished.workflow_id, origin: 'history', conversationId: activeConversationId })
  }, [publications, activeConversationId, activity])
  const previousResume = useRef<string>()
  useEffect(() => {
    const id = previousResume.current
    previousResume.current = resuming ? last.trace?.triggering_action_id ?? undefined : undefined
    if (id && !resuming) {
      activity.notify({ source: 'chat', id, origin: 'history', conversationId: activeConversationId })
    }
  }, [resuming, last?.trace?.triggering_action_id, activeConversationId, activity])
  useEffect(() => {
    if (options.canSend !== false && primaryPendingProposal?.id) triggerCacheWarmup()
  }, [options.canSend, primaryPendingProposal?.id])
  const hasPendingProposal = reviewIds.length > 0
  const hiddenReviews = useRef<{ conversation: string; hadReviews: boolean }>()
  const withdrawReviews = useCallback(() => {
    if (!messagesRef.current.some(message => message.pendingAction)) return
    setMessages(previous => previous.map(message => message.pendingAction ? withoutReview(message) : message))
  }, [setMessages])

  // The workspace can hide this conversation without hiding the browser
  // tab. Do not revive the old preview or its controls on the way back.
  useEffect(() => {
    if (!activeConversationId || isStreaming || activeStreamRef.current || approvalRef.current) return
    if (options.visible === false) {
      if (hiddenReviews.current?.conversation !== activeConversationId || hasPendingProposal) {
        hiddenReviews.current = { conversation: activeConversationId, hadReviews: hasPendingProposal }
      }
      if (hasPendingProposal) withdrawReviews()
    } else if (hiddenReviews.current?.conversation === activeConversationId) {
      const { hadReviews } = hiddenReviews.current
      hiddenReviews.current = undefined
      // Another device may have created the linked review while this
      // conversation was hidden. Consume the return event only once.
      if (hadReviews || (options.reviewTarget && reviewId !== options.reviewTarget)) {
        void hydrateFromServer(activeConversationId, { pollUntilMessageCount: 0 }).catch(() => {})
      }
    }
  }, [options.visible, options.reviewTarget, reviewId, activeConversationId, hasPendingProposal, isStreaming, hydrateFromServer, withdrawReviews])

  // MCP, another conversation or a background operation can replace the
  // reviewed ledger version. Never keep showing the previous authorization.
  useEffect(() => activity.subscribe(decision => {
    if (!decision || decision.origin === 'history' || !activeConversationId
      || activeConversationIdRef.current !== activeConversationId || approvalRef.current) return
    const sameChat = decision.source === 'chat' && decision.conversationId === activeConversationId
    if (!sameChat && !hasPendingProposal) return
    if (sameChat && decision.id === reviewId) {
      bufferRef.current?.flush()
      bufferRef.current = null
      activeStreamRef.current = null
    }
    if (!activeStreamRef.current) {
      withdrawReviews()
      void hydrateFromServer(activeConversationId, { pollUntilMessageCount: 0 }).catch(() => {})
    }
  }), [activity, activeConversationId, reviewId, hasPendingProposal, hydrateFromServer, withdrawReviews])

  useEffect(() => {
    if (!activeConversationId || !Number.isFinite(nextExpiry)) return
    const timer = window.setTimeout(() => {
      setMessages(previous => previous.map(message => {
        if (!message.requireUserInput) return message
        const actions = message.pendingActions ?? (message.pendingAction ? [message.pendingAction] : [])
        if (actions.every(isExecutablePendingAction)) return message
        // Expiration invalidates the entire reviewed group, even offline.
        return withoutReview(message)
      }))
      if (!isStreaming && !approvalRef.current && !activeStreamRef.current) {
        void hydrateFromServer(activeConversationId, { pollUntilMessageCount: 0 }).catch(() => {})
      }
    }, Math.min(2147483647, Math.max(0, nextExpiry - Date.now() + 1)))
    return () => window.clearTimeout(timer)
  }, [activeConversationId, hydrateFromServer, isStreaming, nextExpiry, setMessages])
  useEffect(() => {
    if (isStreaming || !activeConversationId) return
    const onVisible = () => {
      if (document.hidden || approvalRef.current || activeStreamRef.current
        || activeConversationIdRef.current !== activeConversationId) return
      // A different tab may have started a run or resolved a review.
      withdrawReviews()
      hydrateFromServer(activeConversationId, cachedRecovery(activeConversationId)).catch(() => {})
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [activeConversationId, hydrateFromServer, isStreaming, withdrawReviews])
  const sendMessage = useCallback(
    (text: string, filePaths: string[] = [], revision?: string) => {
      if (isStreaming || !canSendRef.current) return
      remembered.current = undefined
      const clientRequestId = generateId()
      let draftId = activeConversationId
      const settleDraft = revision ? undefined : options.drafts?.submit(draftId)
      if (revision && activeConversationId) options.drafts?.stageRevision(activeConversationId, revision, text, clientRequestId)
      const userMsg: Message = { id: generateId(), role: 'user', content: text, clientRequestId,
        ...(revision ? { revisionDraft: true } : {}) }
      const agentMsg: Message = {
        id: generateId(),
        role: 'agent',
        content: '',
        clientRequestId,
        isStreaming: true,
      }
      bufferRef.current?.flush()
      const expectedMessageCount = messagesRef.current.length + 2
      activeStreamRef.current = { convId: activeConversationId, expectedMessageCount, clientRequestId }
      const ownsActiveStream = () => ownsChatStream(
        mountedRef.current,
        activeStreamRef.current?.clientRequestId,
        clientRequestId,
      )
      if (activeConversationId) {
        savePendingRequest(activeConversationId, clientRequestId)
      }

      let recoveryRequestId: string | undefined = clientRequestId
      // Only a completed v3 stream may offer one in-memory suggestion. Keep
      // the full event out of optimistic messages, history and cache writes.
      let candidate: GuideEvent | undefined
      let guideBlocked = !options.guideClient || filePaths.length > 0
      const saveStream = createStreamCache(clientRequestId)
      const buffer = createChatStreamBuffer((chunk) => {
        if (!ownsActiveStream()) return
        if (chunk.type === 'tool_detail') {
          const current = messagesRef.current[messagesRef.current.length - 1]
          const agent = current?.id === agentMsg.id ? current : messagesRef.current.find(row => row.id === agentMsg.id)
          toolFeed.record(activeConversationIdRef.current, chunk, agent?.trace?.activities)
          return
        }
        if (revision && activeConversationId && chunk.type === 'run_status'
          && (chunk.agent_runs ?? (chunk.run ? [chunk.run] : [])).some(run =>
            run.conversation_id === activeConversationId && run.client_request_id === clientRequestId)) {
          options.drafts?.accepted(activeConversationId, clientRequestId)
        }
        if (chunk.type?.startsWith('guide_')) {
          if (candidate || guideBlocked) { guideBlocked = true; return }
          const guide = asGuideChange(chunk.guide)
          if (chunk.type === 'guide_unchanged') candidate = { status: 'unchanged' }
          else if (chunk.type === 'guide_skipped') candidate = { status: 'skipped' }
          else if (chunk.type === 'guide_review' && guide && typeof chunk.review_id === 'string'
            && chunk.review_id && typeof chunk.diff === 'string' && chunk.diff.trim()) {
            candidate = { status: 'pending', review_id: chunk.review_id, guide, diff: chunk.diff }
          } else guideBlocked = true
          return
        }
        const processing = processingStateFromChunk(chunk)?.state
        if (processing === 'failed' || processing === 'waiting_for_review'
          || (chunk.type === 'run_status' && chunk.run?.status === 'failed')
          || chunk.require_user_input || chunk.pending_action || chunk.pending_actions?.length
          || chunk.active_pending_action) guideBlocked = true
        if (chunk.type === 'conversation_created' && chunk.conversation) {
          draftId = chunk.conversation.id
          preserveMessagesForCreatedId.current = chunk.conversation.id
          setActiveConversationId(chunk.conversation.id)
          activeConversationIdRef.current = chunk.conversation.id
          if (activeStreamRef.current) {
            activeStreamRef.current = { ...activeStreamRef.current, convId: chunk.conversation.id }
            savePendingRequest(chunk.conversation.id, activeStreamRef.current.clientRequestId)
            buffer.scheduleSave()
          }
          createdRef.current?.(chunk.conversation)
          return
        }
        if (chunk.type === 'conversation_title_updated' && chunk.conversation) {
          updatedRef.current?.(chunk.conversation)
          return
        }
        if ((chunk.type === 'run_status' || chunk.type === 'history_snapshot') && chunk.publication_states
          && activeConversationIdRef.current) observePublications(activeConversationIdRef.current, chunk)
        if (chunk.type === 'history_snapshot' && (chunk.messages || chunk.structured_messages?.length)) {
          const convId = activeConversationIdRef.current
          if (convId) {
            const mapped = mapChatSnapshot(convId, chunk, chunk.require_user_input, messagesRef.current)
            const reconciled = mergeWithOptimisticMessages(mapped, messagesRef.current, clientRequestId)
            setMessages(reconciled)
            buffer.flush()
          }
          return
        }
        if (chunk.type === 'run_status' && chunk.run && isRunActive(chunk.run)
          && chunk.run.client_request_id !== clientRequestId && chunk.run.conversation_id === activeStreamRef.current?.convId) {
          // Another tab already started this run. Keep ownership of our SSE
          // callbacks, but recover the accepted turn and drop the rejected one.
          recoveryRequestId = chunk.run.client_request_id ?? undefined
          if (recoveryRequestId) savePendingRequest(chunk.run.conversation_id, recoveryRequestId)
          else clearPendingRequest(chunk.run.conversation_id, clientRequestId)
          setMessages((prev) => prev.filter((m) => m.clientRequestId !== clientRequestId))
          return
        }
        const update = chatStreamUpdate(chunk, agentMsg.id, clientRequestId)
        if (!update) return
        setMessages(update.updateMessages)
        if (update.stopStreaming) {
          buffer.flush()
          setIsStreaming(false)
        }
      }, () => {
        const convId = activeStreamRef.current?.convId
        if (convId && ownsActiveStream()) saveStream(convId, messagesRef.current)
      })
      bufferRef.current = buffer
      setMessages((prev) => [...prev, userMsg, agentMsg])
      setIsStreaming(true)

      const endStream = () => {
        settleDraft?.('done', draftId)
        if (!ownsActiveStream()) return
        buffer.drain()
        setMessages((prev) => updateChatMessage(prev, agentMsg.id, (m) =>
          m.isStreaming ? { ...m, isStreaming: false, reviewCandidates: undefined } : m,
        ))
        buffer.flush()
        bufferRef.current = null
        setIsStreaming(false)
        const activeStream = activeStreamRef.current
        activeStreamRef.current = null
        if (activeStream?.convId) {
          hydrateFromServer(activeStream.convId, {
            pollUntilMessageCount: recoveryRequestId === clientRequestId ? activeStream.expectedMessageCount : 0,
            requireClientRequestId: recoveryRequestId,
          }).catch(() => {})
        }
      }

      const fail = (content: string) => {
        buffer.drain()
        setMessages((prev) => updateChatMessage(prev, agentMsg.id, (m) => ({
          ...m, content, isStreaming: false,
          processing: m.processing?.state === 'failed' ? m.processing : { state: 'failed' },
        })))
        buffer.flush()
      }

      const ctrl = streamChat(
        text,
        activeConversationId,
        filePaths,
        clientRequestId,
        (chunk) => { if (ownsActiveStream()) buffer.push(chunk) },
        (chunk: ChatChunk) => {
          const code = typeof chunk.code === 'string' ? chunk.code : 'UNKNOWN'
          const conflict = isBindingConflict(code)
          const active = ownsActiveStream()
          if (conflict) {
            // A stream has already been accepted. The one-use uploads were
            // consumed. If the user left before receiving a conversation
            // ID, offer the text through the last-draft action instead.
            settleDraft?.('textOnly', draftId, !active)
          }
          if (!active) return
          guideBlocked = true
          if (conflict) {
            options.onGuideConflict?.()
            options.onRejected?.()
            fail(modelError(code))
            return
          }
          if (options.modelChoice && (code.startsWith('MODEL_') || code.startsWith('model_'))) {
            const description = modelError(code)
            options.onModelError?.(description)
            fail(description)
            return
          }
          fail(t('error.agentWithCode', { message: chunk.message ?? t('error.generic'), code: `\`${code}\``, reference: chunk.request_id ?? '' }))
        },
        () => {
          if (!ownsActiveStream()) {
            settleDraft?.('done', draftId)
            return
          }
          const id = activeStreamRef.current?.convId
          endStream()
          if (id && !guideBlocked && candidate && recoveryRequestId === clientRequestId) {
            options.onGuideReview?.(id, candidate, clientRequestId)
          }
        },
        (err, streamStarted) => {
          const changed = err instanceof ModelError && isBindingConflict(err.code)
          const refused = !streamStarted && (changed || err instanceof ChatPreflightError)
          if (!ownsActiveStream()) {
            settleDraft?.(refused ? 'rejected' : 'done', draftId, true)
            if (refused && activeConversationId) {
              withdrawCachedRequest(activeConversationId, clientRequestId)
              options.drafts?.withdraw(activeConversationId, clientRequestId)
            }
            return
          }
          const restore = refused || (!streamStarted && (options.modelChoice || options.guideClient))
          settleDraft?.(restore ? 'rejected' : 'done', draftId)
          if (refused) {
            if (changed) options.onGuideConflict?.()
            options.onRejected?.(err.message)
            // Withdraw only this unsent pair, including any optimistic cache
            // snapshot, before releasing the pending request marker.
            setMessages(prev => prev.filter(message => message.clientRequestId !== clientRequestId))
            buffer.flush()
          } else if (options.modelChoice || options.guideClient) {
            if (options.modelChoice) options.onModelError?.(modelFailure(err))
            if (!streamStarted) options.onRejected?.()
          }
          if (streamStarted && activeStreamRef.current?.convId) {
            endStream()
            return
          }
          if (!refused) fail(options.modelChoice || options.guideClient ? modelFailure(err) : t('error.agent', { message: err.message }))
          setIsStreaming(false)
          const convId = activeStreamRef.current?.convId
          if (convId) clearPendingRequest(convId, clientRequestId)
          bufferRef.current = null
          activeStreamRef.current = null
        },
        options.modelChoice,
        options.guideClient,
      )

      // An abort closes the client transport. The server can still be running.
      ctrl.signal.addEventListener('abort', endStream, { once: true })
    },
    [activeConversationId, hydrateFromServer, observePublications, isStreaming, setMessages, options.drafts, options.modelChoice, options.onModelError, options.onRejected, options.guideClient, options.onGuideReview, options.onGuideConflict],
  )

  const resolvePendingAction = useCallback(async (
    kind: 'confirm' | 'discard' | 'request_changes',
    instructions?: string,
  ) => {
    if (isStreaming || approvalRef.current || !activeConversationId || !reviewId || !primaryPendingProposal
      || selection.current !== reviewId || activeConversationIdRef.current !== activeConversationId
      || !pendingProposal || !messagesRef.current.includes(pendingProposal)
      || !pendingProposals.every(isExecutablePendingAction) || (pendingProposals.length > 1 && !pendingWorkflowId)) return
    const clientRequestId = generateId()
    const settle = activity.begin({ source: 'chat', id: reviewId, conversationId: activeConversationId, origin: 'inline' })
    if (!settle) return
    approvalRef.current = clientRequestId
    const ownsApproval = () => mountedRef.current && approvalRef.current === clientRequestId
      && activeConversationIdRef.current === activeConversationId
    invalidateHydration()
    // The approval card can arrive before the stream's closing events.
    bufferRef.current?.flush()
    bufferRef.current = null
    activeStreamRef.current = null
    const isBatch = pendingProposals.length > 1 && !!pendingWorkflowId
    let continuationStarted = false
    setIsStreaming(true)
    if (kind === 'confirm') {
      setMessages((prev) =>
        prev.map((message) =>
          message.pendingActions?.some((action) => action.id === primaryPendingProposal.id) || message.pendingAction?.id === primaryPendingProposal.id
            ? {
                ...message,
                processing: { state: 'applying_changes', ledgerMutationState: 'applying_changes' },
                isStreaming: true,
              }
            : message,
        ),
      )
    }
    try {
      if (kind === 'request_changes') {
        options.drafts?.stageRevision(activeConversationId, reviewId, instructions ?? '')
        const response = isBatch && pendingWorkflowId
          ? await requestWorkflowPendingActionChanges(pendingWorkflowId, instructions ?? '', clientRequestId, pendingProposals)
          : await requestPendingActionChanges(activeConversationId, primaryPendingProposal.id, instructions ?? '', clientRequestId)
        if (!ownsApproval()) return
        const revisionText = instructions ?? ''
        setMessages((prev) =>
          prev.map((message) =>
            message.pendingActions?.some((action) => action.id === primaryPendingProposal.id) || message.pendingAction?.id === primaryPendingProposal.id
              ? {
                  ...message,
                  pendingAction: undefined,
                  pendingActions: undefined,
                  requireUserInput: false,
                  processing: undefined,
                  isStreaming: false,
                }
              : message,
          ),
        )
        const usedResponse = applyHistoryLikeResponse(response)
        if (!usedResponse) {
          await hydrateFromServer(activeConversationId)
          if (!ownsApproval()) return
        }
        if (canSendRef.current && currentDestination.current === destination && revisionText.trim()) {
          setIsStreaming(false)
          continuationStarted = true
          sendMessage(revisionText, [], reviewId)
          return
        }
        return
      }
      const response = kind === 'confirm'
        ? isBatch && pendingWorkflowId
          ? await confirmWorkflowPendingActions(pendingWorkflowId, clientRequestId, pendingProposals)
          : await confirmPendingAction(activeConversationId, primaryPendingProposal.id, clientRequestId)
        : isBatch && pendingWorkflowId
          ? await discardWorkflowPendingActions(pendingWorkflowId, clientRequestId, pendingProposals)
          : await discardPendingAction(activeConversationId, primaryPendingProposal.id, clientRequestId)
      if (!ownsApproval()) return
      const usedResponse = applyHistoryLikeResponse(response)
      if (!usedResponse) {
        await hydrateFromServer(activeConversationId, response.last_client_request_id
          ? { requireClientRequestId: response.last_client_request_id }
          : undefined)
        if (!ownsApproval()) return
      }
      if (usedResponse && (observePublications(activeConversationId, response)
        || response.agent_runs?.some(run => run.triggering_action_id && isRunActive(run)))) {
        // The server owns the continuation. A receipt is never a user prompt.
        void hydrateFromServer(activeConversationId, { pollUntilMessageCount: 0 }).catch(() => {})
      }
    } catch (reason) {
      if (!ownsApproval()) return
      if (kind === 'confirm' && primaryPendingProposal.workflow_id) {
        // The user decision can be durable before the Git result. Preserve
        // the exact identity, never resubmit or reopen it from a stale GET.
        trackUnconfirmed(activeConversationId, primaryPendingProposal.workflow_id,
          pendingProposals.map(({ id, payload_digest }) => ({ id, payload_digest })))
        setMessages(previous => previous.map(item => item.pendingAction?.workflow_id === primaryPendingProposal.workflow_id
          ? { ...item, pendingAction: undefined, pendingActions: undefined, requireUserInput: false, processing: undefined, isStreaming: false }
          : item))
        void hydrateFromServer(activeConversationId, {
          pollUntilMessageCount: 0, allowActive: dispatchRefused(reason) ? primaryPendingProposal.workflow_id : undefined,
        }).catch(() => {})
        return
      }
      setMessages((prev) =>
        prev.map((item) =>
          item.pendingActions?.some((action) => action.id === primaryPendingProposal.id) || item.pendingAction?.id === primaryPendingProposal.id
            ? {
                ...item,
                content: item.content || pendingActionText(item.pendingAction ?? primaryPendingProposal),
                processing: { state: 'failed', title: 'Review outcome unknown' },
                requireUserInput: false,
                isStreaming: false,
              }
            : item,
        ),
      )
      // Another tab may already have published. Only a receipt can settle it.
      await hydrateFromServer(activeConversationId).catch(() => {})
    } finally {
      settle()
      if (ownsApproval()) {
        approvalRef.current = null
        if (!continuationStarted) setIsStreaming(false)
      }
    }
  }, [activeConversationId, activity, reviewId, applyHistoryLikeResponse, hydrateFromServer, invalidateHydration, observePublications, trackUnconfirmed, isStreaming, pendingProposal, pendingProposals, pendingWorkflowId, primaryPendingProposal, sendMessage, setMessages, options.drafts, destination])

  const commit = useCallback(() => {
    if (primaryPendingProposal) {
      void resolvePendingAction('confirm')
    }
  }, [primaryPendingProposal, resolvePendingAction])
  const requestChanges = useCallback((text: string) => {
    if (canSendRef.current && primaryPendingProposal) void resolvePendingAction('request_changes', text)
  }, [primaryPendingProposal, resolvePendingAction])
  const editBeforeCommit = useCallback(() => {
    if (primaryPendingProposal) void resolvePendingAction('discard')
  }, [primaryPendingProposal, resolvePendingAction])

  const refreshPublication = (id: string) => {
    if (activeConversationId && !approvalRef.current && !activeStreamRef.current) {
      void hydrateFromServer(activeConversationId, { pollUntilMessageCount: 0, allowActive: id }).catch(() => {})
    }
  }
  return { messages: visibleMessages, isStreaming, publications, refreshPublication, hasPendingProposal, reviewIds, reviewId, selectedReview: pendingProposal, pendingProposalCount: pendingProposals.length,
    sendMessage, commit, requestChanges, editBeforeCommit, toolFeed }
}
