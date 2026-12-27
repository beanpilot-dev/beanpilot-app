import { isGuest, isOwnerRuntime } from '../runtime'
import type { Message } from './chat-state'

// Reloading a demo must drop transcripts, including in-flight messages.
const temporary = new Map<string, string>()
const memoryCache = {
  getItem: (key: string) => temporary.get(key) ?? null,
  setItem: (key: string, value: string) => { temporary.set(key, value) },
  removeItem: (key: string) => { temporary.delete(key) },
}
const chatCache = () => isOwnerRuntime() ? null : isGuest() ? memoryCache : localStorage

const STORAGE_KEY = (convId: string) => `chat_messages_${convId}`
const PENDING_REQUEST_KEY = (convId: string) => `chat_pending_request_${convId}`

function readMessages(convId: string): Message[] | null {
  try {
    const raw = chatCache()?.getItem(STORAGE_KEY(convId))
    return raw ? (JSON.parse(raw) as Message[]) : null
  } catch {
    return null
  }
}

export function loadMessages(convId: string): Message[] {
  const messages = readMessages(convId)
  if (!messages) return []
  return messages.map((m) => ({ ...m, isStreaming: false }))
    .filter((m) => !(m.role === 'agent' && !m.content))
}

export function cachedRecovery(convId: string) {
  const messages = readMessages(convId) ?? []
  const pending = loadPendingRequestId(convId)
    ?? messages.find((m) => m.isStreaming && m.clientRequestId)?.clientRequestId
  const inFlight = pending || messages.some((m) => m.isStreaming)
  return {
    requireClientRequestId: pending,
    pollUntilMessageCount: inFlight ? messages.length : messages.filter((m) => m.role !== 'agent' || m.content).length,
  }
}

// Storage may be full or disabled. A failed optimistic cache write must never
// interrupt the stream or prevent recovery from server history.
function writeCache(key: string, value: unknown) {
  try {
    if (value === null) chatCache()?.removeItem(key)
    else chatCache()?.setItem(key, JSON.stringify(value))
  } catch {
    // Keep the in-memory conversation usable.
  }
}

export function saveMessages(convId: string, messages: Message[]) {
  writeCache(STORAGE_KEY(convId), messages)
}

export function savePendingRequest(convId: string, clientRequestId: string) {
  writeCache(PENDING_REQUEST_KEY(convId), { clientRequestId })
}

export function loadPendingRequestId(convId: string): string | null {
  try {
    const raw = chatCache()?.getItem(PENDING_REQUEST_KEY(convId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as { clientRequestId?: unknown }
    return typeof parsed.clientRequestId === 'string' ? parsed.clientRequestId : null
  } catch {
    return null
  }
}

export function clearPendingRequest(convId: string, clientRequestId?: string) {
  if (!clientRequestId || loadPendingRequestId(convId) === clientRequestId) {
    writeCache(PENDING_REQUEST_KEY(convId), null)
  }
}
