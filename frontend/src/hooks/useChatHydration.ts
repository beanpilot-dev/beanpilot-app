import { useCallback, useEffect, useRef } from 'react'
import type { MutableRefObject, Dispatch, SetStateAction } from 'react'
import { getConversationHistory } from '../api/conversations'
import { syncHistory } from './history-sync'
import type { ConversationHistory } from '../api/contracts/chat'
import type { Message } from './chat-state'
import { isRunActive, mapHistoryMessages, mergeWithOptimisticMessages } from './chat-utils'
import {
  cachedRecovery,
  clearPendingRequest,
  saveMessages,
} from './useChatCache'

export interface UseChatHydrationParams {
  onHistory?: (history: ConversationHistory) => void
  conversationId: string | null
  setMessages: Dispatch<SetStateAction<Message[]>>
  activeConversationIdRef: MutableRefObject<string | null>
  messagesRef: MutableRefObject<Message[]>
  activeStreamRef: MutableRefObject<{ convId: string | null; expectedMessageCount: number; clientRequestId: string } | null>
  preserveMessagesForCreatedId: MutableRefObject<string | null>
}

export function shouldContinueHydrationPolling(input: {
  requiresClientRequestId: boolean
  matchingRunActive: boolean
  matchingRunFound: boolean
  hasExpectedRequest: boolean
  mappedMessageCount: number
  targetMessageCount: number
  elapsedMs: number
}): boolean {
  if (input.matchingRunActive) return true
  if (input.requiresClientRequestId) {
    return !input.matchingRunFound && !input.hasExpectedRequest && input.elapsedMs < 90000
  }
  return input.mappedMessageCount < input.targetMessageCount && input.elapsedMs < 60000
}

export function hasHydrationRequestEvidence(input: {
  requiresClientRequestId: boolean
  matchingRunFound: boolean
  latestRequestMatches: boolean
}): boolean {
  return !input.requiresClientRequestId || input.matchingRunFound || input.latestRequestMatches
}

export function shouldRetryHydrationAfterError(input: {
  requiresClientRequestId: boolean
  activeRunObserved: boolean
  elapsedMs: number
}): boolean {
  return input.activeRunObserved || (input.requiresClientRequestId && input.elapsedMs < 90000)
}

export function useChatHydration({
  onHistory,
  conversationId,
  setMessages,
  activeConversationIdRef,
  messagesRef,
  activeStreamRef,
  preserveMessagesForCreatedId,
}: UseChatHydrationParams): {
  invalidateHydration: () => void
  hydrateFromServer: (convId: string, options?: { pollUntilMessageCount?: number; requireClientRequestId?: string }) => Promise<void>
} {
  const hydrationRunRef = useRef(0)
  const invalidateHydration = useCallback(() => { hydrationRunRef.current += 1 }, [])
  const snapshot = useRef<{ history: ConversationHistory; mapped: Message[] }>()

  const hydrateFromServer = useCallback(async (
    convId: string,
    options: { pollUntilMessageCount?: number; requireClientRequestId?: string } = {},
  ) => {
    const run = hydrationRunRef.current + 1
    hydrationRunRef.current = run
    const targetMessageCount = options.pollUntilMessageCount ?? messagesRef.current.length
    const startedAt = Date.now()
    let activeRunObserved = false

    const isCurrent = () => hydrationRunRef.current === run && activeConversationIdRef.current === convId
    let lastApplied: ConversationHistory | undefined
    while (isCurrent()) {
      let history: ConversationHistory | undefined
      try {
        history = await syncHistory(getConversationHistory, convId, snapshot.current?.history, isCurrent)
      } catch (error) {
        if (hydrationRunRef.current !== run || activeConversationIdRef.current !== convId) {
          return
        }
        if (!shouldRetryHydrationAfterError({
          requiresClientRequestId: Boolean(options.requireClientRequestId),
          activeRunObserved,
          elapsedMs: Date.now() - startedAt,
        })) {
          throw error
        }
        await new Promise((resolve) => window.setTimeout(resolve, 2000))
        continue
      }
      if (!history || !isCurrent()) {
        return
      }
      const activeStream = activeStreamRef.current
      if (activeStream && (activeStream.convId === null || activeStream.convId === convId)) {
        return
      }
      const mapped = snapshot.current?.history === history ? snapshot.current.mapped : mapHistoryMessages(history)
      snapshot.current = { history, mapped }
      const matchingRun = options.requireClientRequestId
        ? history.agent_runs?.find((item) => item.client_request_id === options.requireClientRequestId)
        : history.agent_runs?.find(isRunActive)
      const matchingRunActive = isRunActive(matchingRun)
      if (matchingRunActive) activeRunObserved = true
      const latestRequestMatches = history.last_client_request_id === options.requireClientRequestId
      const hasExpectedRequest = hasHydrationRequestEvidence({
        requiresClientRequestId: Boolean(options.requireClientRequestId),
        matchingRunFound: Boolean(matchingRun),
        latestRequestMatches,
      })

      const elapsedMs = Date.now() - startedAt
      const shouldPoll = shouldContinueHydrationPolling({
        requiresClientRequestId: Boolean(options.requireClientRequestId),
        matchingRunActive,
        matchingRunFound: Boolean(matchingRun),
        hasExpectedRequest,
        mappedMessageCount: mapped.length,
        targetMessageCount,
        elapsedMs,
      })
      if (hasExpectedRequest && lastApplied !== history) {
        lastApplied = history
        onHistory?.(history)
        const reconciled = mergeWithOptimisticMessages(mapped, messagesRef.current, options.requireClientRequestId)
        setMessages(reconciled)
        saveMessages(convId, reconciled)
        if (options.requireClientRequestId && !matchingRunActive) {
          clearPendingRequest(convId, options.requireClientRequestId)
        }
      }
      if (!shouldPoll) {
        if (options.requireClientRequestId && !matchingRun && !hasExpectedRequest) {
          clearPendingRequest(convId, options.requireClientRequestId)
          const settled = messagesRef.current.map((message) =>
            message.clientRequestId === options.requireClientRequestId
              ? { ...message, isStreaming: false }
              : message,
          )
          setMessages(settled)
          saveMessages(convId, settled)
        }
        return
      }
      await new Promise((resolve) => window.setTimeout(resolve, 2000))
    }
  }, [activeConversationIdRef, activeStreamRef, messagesRef, setMessages, onHistory])

  // A buffered stream can finish before React commits its newly assigned id.
  // Keep the in-flight server read for that same conversation across the switch.
  useEffect(() => invalidateHydration, [invalidateHydration])
  useEffect(() => {
    activeConversationIdRef.current = conversationId
    if (snapshot.current?.history.conversation.id !== conversationId) snapshot.current = undefined
    if (conversationId && preserveMessagesForCreatedId.current === conversationId) return
    if (!conversationId) {
      invalidateHydration()
      return
    }
    hydrateFromServer(conversationId, cachedRecovery(conversationId)).catch(() => {
      // Keep optimistic cache if server history temporarily unavailable.
    })
  }, [activeConversationIdRef, conversationId, hydrateFromServer, invalidateHydration, preserveMessagesForCreatedId])

  return { hydrateFromServer, invalidateHydration }
}
