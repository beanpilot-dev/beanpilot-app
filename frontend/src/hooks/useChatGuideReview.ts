import { useEffect, useRef, useState } from 'react'
import { decideGuide, type GuideDecision, type GuideEvent } from '../api/guide'
import type { LedgerGuide } from './useLedgerGuide'

type Event = GuideEvent | { status: 'discarded' | 'stale' | 'undone' | 'cleared' }

// Keep at most one transient receipt for this page and conversation.
export function useChatGuideReview(enabled: boolean, conversationId: string | null, guide: LedgerGuide) {
  const [current, setCurrent] = useState<{ id: string | null; event: Event } | null>(null)
  const [working, setWorking] = useState(false)
  const active = useRef<AbortController | null>(null)
  useEffect(() => {
    setCurrent(value => enabled && value?.id === conversationId ? value : null)
    setWorking(false)
    return () => {
      active.current?.abort()
      active.current = null
    }
  }, [enabled, conversationId])

  const event = enabled && current?.id === conversationId ? current.event : null
  async function decide(decision: GuideDecision) {
    if (!event || !('review_id' in event) || !guide.data?.csrf_token || active.current) return
    const controller = new AbortController()
    active.current = controller
    setWorking(true)
    try {
      const result = await decideGuide(guide.data.csrf_token, event.review_id, decision, controller.signal)
      if (controller.signal.aborted) return
      const next: Event = result.status !== 'applied' ? result
        : decision === 'undo' ? { status: 'undone' }
        : event.guide.action === 'clear' ? { status: 'cleared' }
        : { ...event, status: 'applied' }
      setCurrent({ id: conversationId, event: next })
    } catch {
      if (!controller.signal.aborted) setCurrent({ id: conversationId, event: { status: 'unknown' } })
    } finally {
      if (!controller.signal.aborted) {
        setWorking(false)
        active.current = null
      }
    }
  }
  return {
    event, working, decide,
    clear: () => setCurrent(null),
    receive(id: string | null, event: GuideEvent) {
      if (enabled) setCurrent({ id, event })
    },
  }
}

export type ChatGuideReviewState = ReturnType<typeof useChatGuideReview>
