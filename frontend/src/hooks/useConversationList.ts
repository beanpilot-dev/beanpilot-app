import { useCallback, useEffect, useRef, useState } from 'react'
import type { ApprovalSummary } from '../api/contracts/approvals'
import type { Conversation } from '../api/contracts/chat'
import { isPendingConversationTitle, listConversations } from '../api/conversations'

export function useConversationList(
  userId: string | undefined, activeId: string | null, refreshKey: number, summary?: ApprovalSummary | null,
) {
  const [list, setList] = useState<{ owner: string; items: Conversation[] } | null>(null)
  const [badgeRefresh, setBadgeRefresh] = useState(0)
  const badges = useRef<{ revision?: string; local?: boolean; failed?: boolean }>({})
  const refreshBadges = useCallback(() => {
    // The local decision already requests a fresh list and summary. Adopt
    // that summary as the baseline, without another identical list read.
    badges.current.local = !document.hidden
    setBadgeRefresh(value => value + 1)
  }, [])

  useEffect(() => { badges.current = {} }, [userId])
  useEffect(() => {
    const previous = badges.current
    const revision = summary?.chat_revision
    if (userId && typeof revision === 'string' && revision && !summary?.unavailable_sources.includes('chat')) {
      if (previous.failed || (!previous.local && previous.revision !== undefined && previous.revision !== revision)) {
        setBadgeRefresh(value => value + 1)
      }
      previous.revision = revision
    }
    // A hidden tab or degraded read is not evidence that counts changed.
    // Retain the last good revision and compare it on the next success.
    previous.local = false
  }, [userId, summary])

  useEffect(() => {
    if (!userId) {
      setList(null)
      return
    }
    let cancelled = false
    badges.current.failed = false
    listConversations()
      .then((items) => { if (!cancelled) setList({ owner: userId, items }) })
      .catch(() => {
        if (cancelled) return
        badges.current.failed = true
        setList((current) => current?.owner === userId ? current : { owner: userId, items: [] })
      })
    // An older response may still contain a temporary title.
    return () => { cancelled = true }
  }, [userId, activeId, refreshKey, badgeRefresh])

  // Creation and title events can arrive before the list has loaded. Keep
  // list-only metadata such as pending review counts on existing rows.
  function mergeConversation(conversation: Conversation) {
    if (!userId) return
    setList((current) => {
      const items = current?.owner === userId ? current.items : []
      const index = items.findIndex((item) => item.id === conversation.id)
      if (index < 0) return { owner: userId, items: [conversation, ...items] }
      if (!isPendingConversationTitle(items[index])) return current
      const updated = items.slice()
      updated[index] = { ...items[index], name: conversation.name }
      return { owner: userId, items: updated }
    })
  }

  const conversations = list?.owner === userId ? list?.items : undefined
  return { conversations: conversations ?? [], loading: !conversations, mergeConversation, refreshBadges }
}
