import { useCallback, useEffect, useRef, useState } from 'react'
import type { MutableRefObject, Dispatch, SetStateAction } from 'react'
import { getConversationHistory } from '../api/conversations'
import { syncHistory } from './history-sync'
import type { ConversationHistory } from '../api/contracts/chat'
import type { Message } from './chat-state'
import { isRunActive, mapHistoryMessages, mergeWithOptimisticMessages } from './chat-utils'
import { checkPublication, inaccessible, isPublishing, publicationSnapshot, type Publication } from './chat-publications'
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
  publishing?: boolean
  requiresClientRequestId: boolean
  matchingRunActive: boolean
  matchingRunFound: boolean
  hasExpectedRequest: boolean
  mappedMessageCount: number
  targetMessageCount: number
  elapsedMs: number
}): boolean {
  if (input.matchingRunActive || input.publishing) return true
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
  checkingPublication?: boolean
  requiresClientRequestId: boolean
  activeRunObserved: boolean
  elapsedMs: number
}): boolean {
  return input.checkingPublication || input.activeRunObserved || (input.requiresClientRequestId && input.elapsedMs < 90000)
}

function waitForNextRead(signal: AbortSignal) {
  return new Promise<void>(resolve => {
    function done() {
      signal.removeEventListener('abort', done)
      document.removeEventListener('visibilitychange', whenVisible)
      window.clearTimeout(timer)
      resolve()
    }
    function whenVisible() {
      if (!document.hidden) done()
    }
    const timer = window.setTimeout(() => {
      if (document.hidden) document.addEventListener('visibilitychange', whenVisible)
      else done()
    }, 2000)
    signal.addEventListener('abort', done, { once: true })
  })
}

type Progress = { conversation: string; items: Publication[] }

export function useChatHydration({
  onHistory,
  conversationId,
  setMessages,
  activeConversationIdRef,
  messagesRef,
  activeStreamRef,
  preserveMessagesForCreatedId,
}: UseChatHydrationParams) {
  const hydrationRunRef = useRef(0)
  const reader = useRef<AbortController>()
  const invalidateHydration = useCallback(() => {
    hydrationRunRef.current += 1
    reader.current?.abort()
  }, [])
  const snapshot = useRef<{ history: ConversationHistory; mapped: Message[] }>()
  const progress = useRef<Progress>()
  const [rendered, setRendered] = useState<Progress>()
  const getPublications = useCallback((convId: string) =>
    progress.current?.conversation === convId ? progress.current.items : [], [])
  const storePublications = useCallback((convId: string, items: Publication[]) => {
    const previous = getPublications(convId)
    if (previous.length === items.length && previous.every((item, index) => {
      const current = items[index]
      return item.workflow_id === current.workflow_id && item.state === current.state
        && item.members === current.members && item.finalRead === current.finalRead
    })) return
    progress.current = { conversation: convId, items }
    setRendered(progress.current)
  }, [getPublications])
  const observePublications = useCallback((convId: string, response: Parameters<typeof publicationSnapshot>[1]) => {
    const items = publicationSnapshot(getPublications(convId), response, false)
    storePublications(convId, items)
    return items.some(isPublishing)
  }, [getPublications, storePublications])
  const trackUnconfirmed = useCallback((convId: string, workflow: string, members: Publication['members']) => {
    storePublications(convId, [
      ...getPublications(convId).filter(item => item.workflow_id !== workflow),
      { workflow_id: workflow, members, state: 'unknown' },
    ])
  }, [getPublications, storePublications])

  const hydrateFromServer = useCallback(async (
    convId: string,
    options: { pollUntilMessageCount?: number; requireClientRequestId?: string; allowActive?: string } = {},
  ) => {
    const run = hydrationRunRef.current + 1
    hydrationRunRef.current = run
    reader.current?.abort()
    const controller = new AbortController()
    reader.current = controller
    const { signal } = controller
    const targetMessageCount = options.pollUntilMessageCount ?? messagesRef.current.length
    const startedAt = Date.now()
    let activeRunObserved = messagesRef.current.some(message =>
      message.trace?.conversation_id === convId && !!message.trace.triggering_action_id && isRunActive(message.trace))

    const isCurrent = () => hydrationRunRef.current === run && activeConversationIdRef.current === convId
    let lastApplied: ConversationHistory | undefined
    while (isCurrent()) {
      let history: ConversationHistory | undefined
      let interrupted = false
      try {
        history = await syncHistory((id, after) => getConversationHistory(id, after, signal), convId, snapshot.current?.history, isCurrent)
        if (!history || !isCurrent() || activeStreamRef.current) return
        const items = publicationSnapshot(getPublications(convId), history, true)
        for (let index = items.length - 1; index >= 0; index--) {
          const item = items[index]
          if (item.state !== 'unknown') continue
          const checked = await checkPublication(item, history, signal, options.allowActive).catch(reason => {
            // A missing detail must not suppress the recorded decision,
            // the rest of the history or a different workflow's receipt.
            if (!inaccessible(reason)) interrupted = true
            return item
          })
          if (!isCurrent() || activeStreamRef.current) return
          if (checked) items[index] = checked
          else items.splice(index, 1)
        }
        storePublications(convId, items)
      } catch (error) {
        if (hydrationRunRef.current !== run || activeConversationIdRef.current !== convId) {
          return
        }
        const tracked = getPublications(convId)
        if (inaccessible(error)) {
          storePublications(convId, tracked.map(item => ({ ...item, state: 'unknown' })))
          return
        }
        if (!shouldRetryHydrationAfterError({
          checkingPublication: tracked.some(item => item.state !== 'reconciliation_required'),
          requiresClientRequestId: Boolean(options.requireClientRequestId),
          activeRunObserved,
          elapsedMs: Date.now() - startedAt,
        })) {
          throw error
        }
        await waitForNextRead(signal)
        continue
      }
      const mapped = snapshot.current?.history === history ? snapshot.current.mapped : mapHistoryMessages(history)
      snapshot.current = { history, mapped }
      const matchingRun = options.requireClientRequestId
        ? history.agent_runs?.find((item) => item.client_request_id === options.requireClientRequestId)
        : history.agent_runs?.find(isRunActive)
      const matchingRunActive = isRunActive(matchingRun)
        || !!history.agent_runs?.some(item => item.triggering_action_id && isRunActive(item))
      if (matchingRunActive) activeRunObserved = true
      const latestRequestMatches = history.last_client_request_id === options.requireClientRequestId
      const hasExpectedRequest = hasHydrationRequestEvidence({
        requiresClientRequestId: Boolean(options.requireClientRequestId),
        matchingRunFound: Boolean(matchingRun),
        latestRequestMatches,
      })

      const elapsedMs = Date.now() - startedAt
      const shouldPoll = shouldContinueHydrationPolling({
        publishing: interrupted || getPublications(convId).some(isPublishing),
        requiresClientRequestId: Boolean(options.requireClientRequestId),
        matchingRunActive,
        matchingRunFound: Boolean(matchingRun),
        hasExpectedRequest,
        mappedMessageCount: mapped.length,
        targetMessageCount: activeRunObserved ? 0 : targetMessageCount,
        elapsedMs,
      })
      if (hasExpectedRequest && lastApplied !== history) {
        lastApplied = history
        onHistory?.(history)
        const reconciled = mergeWithOptimisticMessages(mapped, messagesRef.current, options.requireClientRequestId)
        setMessages(reconciled)
        saveMessages(convId, reconciled, matchingRunActive ? undefined : options.requireClientRequestId)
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
      await waitForNextRead(signal)
    }
  }, [activeConversationIdRef, activeStreamRef, messagesRef, setMessages, onHistory, getPublications, storePublications])

  // A buffered stream can finish before React commits its newly assigned id.
  // Keep the in-flight server read for that same conversation across the switch.
  useEffect(() => invalidateHydration, [invalidateHydration])
  useEffect(() => {
    activeConversationIdRef.current = conversationId
    if (progress.current && progress.current.conversation !== conversationId) {
      progress.current = undefined
      setRendered(undefined)
    }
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

  return {
    hydrateFromServer, invalidateHydration, observePublications, trackUnconfirmed,
    publications: rendered?.conversation === conversationId ? rendered.items : [],
  }
}
