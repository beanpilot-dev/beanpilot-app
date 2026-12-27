import type { ConversationHistory, StructuredConversationMessage } from '../api/contracts/chat'

type FetchHistory = (id: string, after?: number) => Promise<ConversationHistory>

// Only server rows form the prefix. Optimistic messages, hidden rows in the UI
// and cached render state cannot establish a sequence cursor.
export async function syncHistory(
  fetchHistory: FetchHistory,
  id: string,
  previous: ConversationHistory | undefined,
  isCurrent: () => boolean,
): Promise<ConversationHistory | undefined> {
  const base = previous?.conversation.id === id && previous.history_page ? previous : undefined
  const prefix = base?.structured_messages ?? []
  const additional: StructuredConversationMessage[] = []
  let anchor = prefix[prefix.length - 1]
  while (isCurrent()) {
    const after = anchor?.sequence ?? 0
    const response = await fetchHistory(id, after)
    if (!isCurrent()) return
    if (response.conversation.id !== id) throw new Error('Unexpected conversation')
    const page = response.history_page
    if (!page) return response // Previous server version sent a complete history.
    const rows = response.structured_messages
    if (!rows || page.after !== after || page.anchor_id !== (anchor?.id ?? null)
      || (page.has_more && !rows.length)
      || rows.some((row, i) => row.conversation_id !== id || row.sequence !== after + i + 1)) {
      const full = await fetchHistory(id)
      if (!isCurrent()) return
      if (full.conversation.id !== id || full.history_page) throw new Error('Invalid history recovery')
      return full
    }
    additional.push(...rows)
    if (!page.has_more) {
      if (!additional.length && base && base.history_page?.revision === page.revision) return base
      return { ...response, structured_messages: additional.length ? prefix.concat(additional) : prefix }
    }
    anchor = rows[rows.length - 1]
  }
}
