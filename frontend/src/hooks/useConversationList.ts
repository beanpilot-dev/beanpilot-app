import { useEffect, useState } from 'react'
import type { Conversation } from '../api/contracts/chat'
import { isPendingConversationTitle, listConversations } from '../api/conversations'

export function useConversationList(userId: string | undefined, activeId: string | null, refreshKey: number) {
  const [list, setList] = useState<{ owner: string; items: Conversation[] } | null>(null)

  useEffect(() => {
    if (!userId) {
      setList(null)
      return
    }
    let cancelled = false
    listConversations()
      .then((items) => { if (!cancelled) setList({ owner: userId, items }) })
      .catch(() => {
        if (!cancelled) setList((current) => current?.owner === userId ? current : { owner: userId, items: [] })
      })
    // An older response may still contain a temporary title.
    return () => { cancelled = true }
  }, [userId, activeId, refreshKey])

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
  return { conversations: conversations ?? [], loading: !conversations, mergeConversation }
}
