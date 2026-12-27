import { useEffect, useRef, useState } from 'react'
import { decideGuide, type GuideDecision, type GuideReview } from '../api/guide'
import type { LedgerGuide } from './useLedgerGuide'

type Event = ({ status: 'pending' } & GuideReview)
  | { status: 'applied'; review_id: string; undoable: boolean; grantFailed: boolean }
  | { status: 'unchanged' | 'discarded' | 'unknown' | 'stale' | 'undoError' }

// The chat owner stays mounted across workspace pages. Drop the diff on
// resolution and keep just enough receipt metadata to request a new preview.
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
  async function decide(decision: GuideDecision, remember = false) {
    if (!event || !('review_id' in event) || !guide.data?.csrf_token || active.current) return
    const controller = new AbortController()
    active.current = controller
    setWorking(true)
    try {
      const result = await decideGuide(guide.data.csrf_token, event.review_id, decision, remember, controller.signal)
      if (controller.signal.aborted) return
      const next: Event = result.status === 'applied'
        ? { status: 'applied', review_id: event.review_id, grantFailed: remember && !result.remembered,
            undoable: event.status === 'pending' && event.guide.action !== 'clear' }
        : decision === 'undo' && result.status !== 'pending' ? { status: 'undoError' } : result
      setCurrent({ id: conversationId, event: next })
    } catch {
      if (!controller.signal.aborted) setCurrent({ id: conversationId, event: {
        status: decision === 'undo' ? 'undoError' : 'unknown',
      } })
    } finally {
      if (!controller.signal.aborted) {
        setWorking(false)
        active.current = null
        guide.refresh()
      }
    }
  }
  return {
    event, working, decide,
    clear: () => setCurrent(null),
    receive(id: string | null, review: GuideReview | 'unchanged' | 'unknown') {
      if (enabled) setCurrent({ id, event: typeof review === 'string' ? { status: review } : { ...review, status: 'pending' } })
    },
  }
}

export type ChatGuideReviewState = ReturnType<typeof useChatGuideReview>
