import { asGuideChange, type GuideClient, type GuideEvent } from '../api/guide'
import type { Message } from './chat-state'
export type { Message } from './chat-state'
import { type SetStateAction, useCallback, useEffect, useRef, useState } from 'react'
import { useChatHydration } from './useChatHydration'
import type { ChatChunk, Conversation, ConversationHistory, PendingActionResolutionResponse } from '../api/contracts/chat'
import { confirmPendingAction, confirmWorkflowPendingActions, discardPendingAction, discardWorkflowPendingActions, requestPendingActionChanges, requestWorkflowPendingActionChanges } from '../api/pending-actions'
import { ModelError, modelError, modelFailure, type ModelSelection } from '../api/models'
import { streamChat } from '../api/chat'
import { triggerCacheWarmup } from '../api/cache-warmup'
import {
  findActivePendingActions,
  generateId,
  isExecutablePendingAction,
  isRunActive,
  mapChatSnapshot,
  mergeWithOptimisticMessages,
  pendingActionText,
  processingStateFromChunk,
} from './chat-utils'
import {
  clearPendingRequest,
  loadMessages,
  cachedRecovery,
  savePendingRequest,
  saveMessages,
} from './useChatCache'
import { t } from '../i18n'
import { ownsChatStream } from './chat-stream-ownership'
import { createChatStreamBuffer } from './chat-stream-buffer'
import { chatStreamUpdate, updateChatMessage } from './chat-stream-updates'

interface UseChatOptions {
  canSend?: boolean
  modelChoice?: ModelSelection
  guideClient?: GuideClient
  onGuideReview?: (id: string | null, event: GuideEvent, requestId: string) => void
  onHistory?: (history: ConversationHistory) => void
  onGuideConflict?: () => void
  onModelError?: (message: string) => void
  onRejected?: () => void
  onConversationCreated?: (conversation: Conversation) => void
  onConversationUpdated?: (conversation: Conversation) => void
}

function latestPendingProposal(messages: Message[]): Message | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role === 'agent' && message.requireUserInput && !message.isStreaming
      && (message.pendingActions?.some(isExecutablePendingAction) || isExecutablePendingAction(message.pendingAction))) {
      return message
    }
  }
  return null
}

export function useChat(conversationId: string | null, options: UseChatOptions = {}) {
  const [activeConversationId, setActiveConversationId] = useState<string | null>(conversationId)
  const [messages, setRenderedMessages] = useState<Message[]>(() => conversationId ? loadMessages(conversationId) : [])
  const [isStreaming, setIsStreaming] = useState(false)
  const bufferRef = useRef<ReturnType<typeof createChatStreamBuffer> | null>(null)
  const createdRef = useRef(options.onConversationCreated)
  const updatedRef = useRef(options.onConversationUpdated)
  const canSendRef = useRef(options.canSend !== false)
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
    if (!convId || convId !== activeConversationIdRef.current || !response.messages) return false
    const mapped = mapChatSnapshot(convId, response, response.requires_user_input ?? false)
    setMessages(mapped)
    saveMessages(convId, mapped)
    if (response.last_client_request_id) clearPendingRequest(convId, response.last_client_request_id)
    return true
  }, [setMessages])

  useEffect(() => {
    createdRef.current = options.onConversationCreated
    updatedRef.current = options.onConversationUpdated
    canSendRef.current = options.canSend !== false
  }, [options.onConversationCreated, options.onConversationUpdated, options.canSend])

  const { hydrateFromServer, invalidateHydration } = useChatHydration({
    onHistory: options.onHistory,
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
    bufferRef.current = null
    activeStreamRef.current = null
    approvalRef.current = null
    activeConversationIdRef.current = conversationId
    setActiveConversationId(conversationId)
    setIsStreaming(false)
    setMessages(conversationId ? loadMessages(conversationId) : [])
  }, [conversationId, setMessages])

  const pendingProposal = latestPendingProposal(messages)
  const pendingProposals = pendingProposal
    ? findActivePendingActions(pendingProposal.pendingActions ?? (pendingProposal.pendingAction ? [pendingProposal.pendingAction] : []))
    : []
  const primaryPendingProposal = pendingProposals[0] ?? null
  const pendingWorkflowId = pendingProposals.length > 1 && pendingProposals.every((action) => action.workflow_id && action.workflow_id === pendingProposals[0]?.workflow_id)
    ? pendingProposals[0]?.workflow_id ?? null
    : null
  useEffect(() => {
    if (options.canSend !== false && primaryPendingProposal?.id) triggerCacheWarmup()
  }, [options.canSend, primaryPendingProposal?.id])
  const hasPendingProposal = pendingProposals.length > 0
  useEffect(() => {
    if (isStreaming || !activeConversationId) return
    const onVisible = () => {
      if (document.hidden || approvalRef.current || activeStreamRef.current
        || activeConversationIdRef.current !== activeConversationId) return
      // A different tab may have started a run or resolved a review.
      hydrateFromServer(activeConversationId, cachedRecovery(activeConversationId)).catch(() => {})
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [activeConversationId, hydrateFromServer, isStreaming])
  const pendingProposalActionType = pendingProposals.length === 1
    ? pendingProposals[0]?.action_type ?? null
    : null

  const sendMessage = useCallback(
    (text: string, filePaths: string[] = []) => {
      if (isStreaming || !canSendRef.current) return

      const clientRequestId = generateId()
      const userMsg: Message = { id: generateId(), role: 'user', content: text, clientRequestId }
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
      const buffer = createChatStreamBuffer((chunk) => {
        if (!ownsActiveStream()) return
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
        if (chunk.type === 'history_snapshot' && chunk.messages) {
          const convId = activeConversationIdRef.current
          if (convId) {
            const mapped = mapChatSnapshot(convId, chunk, chunk.require_user_input)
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
        if (convId && ownsActiveStream()) saveMessages(convId, messagesRef.current)
      })
      bufferRef.current = buffer
      setMessages((prev) => [...prev, userMsg, agentMsg])
      setIsStreaming(true)

      const endStream = () => {
        if (!ownsActiveStream()) return
        buffer.drain()
        setMessages((prev) => updateChatMessage(prev, agentMsg.id, (m) =>
          m.isStreaming ? { ...m, isStreaming: false } : m,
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
        })))
        buffer.flush()
      }

      const needsBindingRefresh = (code?: string) => code?.toLowerCase() === 'model_guide_conflict' ||
        (!!options.guideClient && code?.toLowerCase() === 'model_conflict')
      const ctrl = streamChat(
        text,
        activeConversationId,
        filePaths,
        clientRequestId,
        (chunk) => { if (ownsActiveStream()) buffer.push(chunk) },
        (chunk: ChatChunk) => {
          if (!ownsActiveStream()) return
          guideBlocked = true
          const code = chunk.code ?? 'UNKNOWN'
          if (needsBindingRefresh(code)) {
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
          if (!ownsActiveStream()) return
          const id = activeStreamRef.current?.convId
          endStream()
          if (id && !guideBlocked && candidate && recoveryRequestId === clientRequestId) {
            options.onGuideReview?.(id, candidate, clientRequestId)
          }
        },
        (err, streamStarted) => {
          if (!ownsActiveStream()) return
          if (err instanceof ModelError && needsBindingRefresh(err.code)) {
            options.onGuideConflict?.()
            options.onRejected?.()
          } else if (options.modelChoice || options.guideClient) {
            if (options.modelChoice) options.onModelError?.(modelFailure(err))
            if (!streamStarted) options.onRejected?.()
          }
          if (streamStarted && activeStreamRef.current?.convId) {
            endStream()
            return
          }
          fail(options.modelChoice || options.guideClient ? modelFailure(err) : t('error.agent', { message: err.message }))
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
    [activeConversationId, hydrateFromServer, isStreaming, setMessages, options.modelChoice, options.onModelError, options.onRejected, options.guideClient, options.onGuideReview, options.onGuideConflict],
  )

  const resolvePendingAction = useCallback(async (
    kind: 'confirm' | 'discard' | 'request_changes',
    instructions?: string,
  ) => {
    if (isStreaming || !activeConversationId || !primaryPendingProposal) return
    const clientRequestId = generateId()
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
        const response = isBatch && pendingWorkflowId
          ? await requestWorkflowPendingActionChanges(pendingWorkflowId, instructions ?? '', clientRequestId)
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
        if (canSendRef.current && revisionText.trim()) {
          setIsStreaming(false)
          continuationStarted = true
          sendMessage(revisionText)
          return
        }
        return
      }
      const response = kind === 'confirm'
        ? isBatch && pendingWorkflowId
          ? await confirmWorkflowPendingActions(pendingWorkflowId, clientRequestId)
          : await confirmPendingAction(activeConversationId, primaryPendingProposal.id, clientRequestId)
        : isBatch && pendingWorkflowId
          ? await discardWorkflowPendingActions(pendingWorkflowId, clientRequestId)
          : await discardPendingAction(activeConversationId, primaryPendingProposal.id, clientRequestId)
      if (!ownsApproval()) return
      const usedResponse = applyHistoryLikeResponse(response)
      if (!usedResponse) {
        await hydrateFromServer(activeConversationId, response.last_client_request_id
          ? { requireClientRequestId: response.last_client_request_id }
          : undefined)
        if (!ownsApproval()) return
      }
      const nextIntent = kind === 'confirm' && response.continuation?.continue_after_approval
        ? response.continuation.next_intent_summary.trim()
        : ''
      if (canSendRef.current && nextIntent) {
        setIsStreaming(false)
        continuationStarted = true
        sendMessage(nextIntent)
        return
      }
    } catch {
      if (!ownsApproval()) return
      setMessages((prev) =>
        prev.map((item) =>
          item.pendingActions?.some((action) => action.id === primaryPendingProposal.id) || item.pendingAction?.id === primaryPendingProposal.id
            ? {
                ...item,
                content: item.content || pendingActionText(item.pendingAction ?? primaryPendingProposal),
                processing: { state: 'failed', title: 'Review outcome unknown' },
                isStreaming: false,
              }
            : item,
        ),
      )
      // Another tab may already have published. Only a receipt can settle it.
      await hydrateFromServer(activeConversationId).catch(() => {})
    } finally {
      if (ownsApproval()) {
        approvalRef.current = null
        if (!continuationStarted) setIsStreaming(false)
      }
    }
  }, [activeConversationId, applyHistoryLikeResponse, hydrateFromServer, invalidateHydration, isStreaming, pendingProposals, pendingWorkflowId, primaryPendingProposal, sendMessage, setMessages])

  const commit = useCallback(() => {
    if (primaryPendingProposal) {
      void resolvePendingAction('confirm')
    }
  }, [primaryPendingProposal, resolvePendingAction])
  const requestChanges = useCallback((text: string) => {
    if (!canSendRef.current) return
    if (primaryPendingProposal) {
      void resolvePendingAction('request_changes', text)
      return
    }
    // Clear pending proposal state so input mode switches to normal
    setMessages((prev) =>
      prev.map((m, i) =>
        i === prev.length - 1 ? { ...m, requireUserInput: false } : m,
      ),
    )
    sendMessage(text)
  }, [primaryPendingProposal, resolvePendingAction, sendMessage])
  const editBeforeCommit = useCallback(() => {
    if (primaryPendingProposal) {
      void resolvePendingAction('discard')
      return
    }
    setMessages((prev) =>
      prev.map((m, i) =>
        i === prev.length - 1 ? { ...m, requireUserInput: false } : m,
      ),
    )
  }, [primaryPendingProposal, resolvePendingAction])

  return { messages, isStreaming, hasPendingProposal, pendingProposalCount: pendingProposals.length, pendingProposalActionType, sendMessage, commit, requestChanges, editBeforeCommit }
}
