import type { Conversation, ConversationStats, ConversationStatsResponse, ConversationHistory } from './contracts/chat'
import { apiFetch, BASE, parseJsonResponse, formatErrorMessage } from './http'

export const TEMP_CONVERSATION_NAME = 'Untitled conversation'

export function isPendingConversationTitle(conversation: Conversation | null | undefined): boolean {
  return conversation?.name === TEMP_CONVERSATION_NAME
}

export async function listConversations(): Promise<Conversation[]> {
  const res = await apiFetch(`${BASE}/conversations`, { credentials: 'include' })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

export async function getConversation(convId: string, signal?: AbortSignal): Promise<Conversation> {
  const res = await apiFetch(`${BASE}/conversations/${convId}`, { credentials: 'include', signal })
  return parseJsonResponse<Conversation>(res)
}

export async function createConversation(
  name: string,
  tag?: string,
  account_whitelist?: string[],
): Promise<Conversation> {
  const res = await apiFetch(`${BASE}/conversations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, tag: tag || null, account_whitelist: account_whitelist || null }),
    credentials: 'include',
  })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

export async function getConversationStats(convId: string): Promise<ConversationStats> {
  const res = await apiFetch(`${BASE}/conversations/${convId}/stats`, { credentials: 'include' })
  const data = await res.json().catch(() => null) as ConversationStatsResponse | null
  if (!res.ok && !data) throw new Error(`HTTP ${res.status}`)
  if (!data) throw new Error('Stats unavailable')
  if (data.status === 'error') {
    const error = typeof data.error === 'string' ? data.error : data.error
    const message = typeof error === 'string' ? error : error?.message ?? 'Stats unavailable'
    return {
      conversation: data.conversation,
      spending: [],
      error: formatErrorMessage(message, typeof error === 'string' ? undefined : error?.request_id),
    }
  }
  return {
    conversation: data.conversation,
    spending: data.spending ?? data.rows ?? [],
    error: null,
  }
}

export async function getConversationHistory(convId: string, after?: number, signal?: AbortSignal): Promise<ConversationHistory> {
  const query = after === undefined ? '' : `?after=${after}`
  const res = await apiFetch(`${BASE}/conversations/${convId}/history${query}`, { credentials: 'include', signal })
  return parseJsonResponse<ConversationHistory>(res)
}
