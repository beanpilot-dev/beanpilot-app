import { useCallback, useEffect, useRef, useState } from 'react'
import { decideGuide, type GuideDecision, type GuideEvent } from '../api/guide'
import type { ConversationHistory } from '../api/contracts/chat'
import type { LedgerGuide } from './useLedgerGuide'
import { useGuideCache } from './useGuideCache'

type Event = GuideEvent | { status: 'discarded' | 'stale' | 'undone' | 'cleared' }
interface Review {
  id: string
  requestId: string
  binding: string
  model: string
  event: Event
}

export function guideMatchesHistory(requestId: string, history: ConversationHistory) {
  if (history.last_client_request_id !== requestId || history.requires_user_input) return false
  const rows = history.structured_messages
  const last = rows?.[rows.length - 1]
  if (!last) return true
  const run = history.agent_runs?.find(item => item.client_request_id === requestId)
  return last.role === 'assistant' && (!run || run.final_assistant_message_id === last.id)
}

// The first message can acquire a conversation ID and model revision before
// its final chunk. Retain the sending ledger and model across that refresh.
export function useChatGuideReview(enabled: boolean, conversationId: string | null, guide: LedgerGuide) {
  const cache = useGuideCache()
  const [current, setCurrent] = useState<Review | null>(null)
  const [working, setWorking] = useState(false)
  const active = useRef<AbortController | null>(null)
  const generation = useRef(0)
  const sentGeneration = generation.current
  const client = guide.client
  const matches = enabled && current && current.id === conversationId
    && current.binding === client?.binding && current.model === client.choice.id
  const event = matches ? current.event : null

  useEffect(() => {
    if (!enabled || (current && current.id !== conversationId) || (client && !matches)) setCurrent(null)
  }, [enabled, conversationId, current, client?.binding, client?.choice.id, matches])

  useEffect(() => {
    function drop() {
      generation.current++
      active.current?.abort()
      active.current = null
      setCurrent(null)
      setWorking(false)
    }
    window.addEventListener('pagehide', drop)
    return () => {
      window.removeEventListener('pagehide', drop)
      active.current?.abort()
      active.current = null
    }
  }, [])

  const onHistory = useCallback((history: ConversationHistory) => {
    setCurrent(previous => previous && guideMatchesHistory(previous.requestId, history) ? previous : null)
  }, [])

  async function decide(decision: GuideDecision) {
    if (!current || !event || !('review_id' in event) || !client || active.current) return
    if (decision === 'undo' ? event.status !== 'applied' || event.guide.deleted : event.status !== 'pending') return
    const controller = new AbortController()
    active.current = controller
    setWorking(true)
    if (decision !== 'discard') cache?.clear()
    const finish = (next: Event) => {
      if (!controller.signal.aborted) setCurrent(previous => previous === current ? { ...current, event: next } : previous)
    }
    try {
      const result = await decideGuide(client.csrf, event.review_id, decision, controller.signal)
      if (result.status !== 'applied') finish(result)
      else if (decision === 'undo') finish({ status: 'undone' })
      else if (decision === 'discard') finish({ status: 'unknown' })
      else if (event.guide.deleted) finish({ status: 'cleared' })
      else finish({ ...event, status: 'applied' })
    } catch {
      finish({ status: 'unknown' })
    } finally {
      if (decision !== 'discard') cache?.clear()
      if (!controller.signal.aborted) {
        setWorking(false)
        active.current = null
      }
    }
  }
  return {
    event, working, decide, onHistory,
    clear: () => setCurrent(null),
    receive(id: string | null, event: GuideEvent, requestId: string) {
      if (enabled && client && id && generation.current === sentGeneration) {
        setCurrent({ id, requestId, binding: client.binding, model: client.choice.id, event })
      }
    },
  }
}

export type ChatGuideReviewState = ReturnType<typeof useChatGuideReview>
