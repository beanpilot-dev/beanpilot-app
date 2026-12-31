import { isGuest, isOwnerRuntime } from '../runtime'
import { generateId, pendingActionFromBlock, transcriptBlock } from './chat-utils'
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
const REVISION_KEY = (convId: string) => `chat_revision_${convId}`
const REPLY_KEY = (convId: string, revision: string) => `chat_reply_${convId}_${revision}`
const PENDING_REQUEST_KEY = (convId: string) => `chat_pending_request_${convId}`

type CachedMessage = Message & { streamRevision?: string }

// Neither a previously active preview nor a cached POST target is evidence
// that this session may still view or act on it. Keep assistant prose and
// durable receipts; only fresh server history restores the review section.
function transcriptOnly(message: CachedMessage): CachedMessage {
  if (!message.pendingAction && !message.pendingActions && !message.requireUserInput && !message.reviewCandidates
    && !message.blocks?.some(pendingActionFromBlock)) return message
  return {
    ...message, blocks: message.blocks?.map(transcriptBlock),
    pendingAction: undefined, pendingActions: undefined, reviewCandidates: undefined, requireUserInput: false,
    processing: message.processing?.state === 'waiting_for_review' ? undefined : message.processing,
  }
}

function readMessages(convId: string): Message[] | null {
  try {
    const storage = chatCache()
    const raw = storage?.getItem(STORAGE_KEY(convId))
    if (!raw) return null
    const messages = JSON.parse(raw) as CachedMessage[]
    if (!Array.isArray(messages)) return null
    // Keep the original array format. A newer snapshot or a different
    // browser tab must never pick up a reply from an older stream.
    const last = messages[messages.length - 1]
    if (last?.streamRevision) {
      const revision = last.streamRevision
      delete last.streamRevision
      try {
        const saved = storage?.getItem(REPLY_KEY(convId, revision))
        const reply = saved && JSON.parse(saved)
        if (reply?.role === 'agent' && reply.id === last.id && reply.clientRequestId === last.clientRequestId) {
          messages[messages.length - 1] = reply
        }
      } catch {
        // A missing or malformed update leaves the original snapshot intact.
      }
    }
    return messages
  } catch {
    return null
  }
}

export function loadMessages(convId: string): Message[] {
  const messages = readMessages(convId)
  if (!messages) return []
  return messages.map((m) => ({ ...transcriptOnly(m), isStreaming: false }))
    .filter((m) => !(m.role === 'agent' && !m.content))
}

export function cachedRecovery(convId: string) {
  const messages = readMessages(convId) ?? []
  const pending = loadPendingRequestId(convId)
    ?? messages.find((m) => m.isStreaming && !m.trace?.triggering_action_id && m.clientRequestId)?.clientRequestId
  const inFlight = pending || messages.some((m) => m.isStreaming && !m.trace?.triggering_action_id)
  return {
    requireClientRequestId: pending,
    pollUntilMessageCount: inFlight ? messages.length : messages.filter((m) => m.role !== 'agent' || m.content).length,
  }
}

// Storage may be full or disabled. A failed optimistic cache write must never
// interrupt the stream or prevent recovery from server history.
function writeCache(key: string, value: unknown) {
  try {
    const storage = chatCache()
    if (!storage) return false
    if (value === null) storage.removeItem(key)
    else storage.setItem(key, JSON.stringify(value))
    return true
  } catch {
    return false
  }
}

function activeRevision(convId: string): string | undefined {
  try {
    const raw = chatCache()?.getItem(REVISION_KEY(convId))
    const value = raw && JSON.parse(raw)
    return typeof value === 'string' ? value : undefined
  } catch {
    return undefined
  }
}

// A tiny ownership marker lets an older tab stop writing without re-reading
// the transcript. Separate reply keys also isolate simultaneous writers.
function saveSnapshot(convId: string, messages: CachedMessage[], pending: string | null, revision?: string) {
  const prior = activeRevision(convId)
  try {
    const storage = chatCache()
    if (!storage) return false
    const encoded = JSON.stringify(messages.flatMap(message => message.revisionDraft ? [] : transcriptOnly(message)))
    if (loadPendingRequestId(convId) !== pending || activeRevision(convId) !== prior) return false
    // Compaction can fit in the quota only after releasing the old reply.
    // Keep its bytes until the replacement succeeds.
    const key = prior && REPLY_KEY(convId, prior)
    const backup = key && storage.getItem(key)
    if (key) storage.removeItem(key)
    try {
      storage.setItem(STORAGE_KEY(convId), encoded)
    } catch {
      if (key && backup && activeRevision(convId) === prior) storage.setItem(key, backup)
      return false
    }
    return writeCache(REVISION_KEY(convId), revision ?? null)
  } catch {
    return false
  }
}

export function saveMessages(convId: string, messages: Message[], settledRequestId?: string | null) {
  // An idle tab can receive history fetched before another tab started
  // streaming. Only a response settling that turn may compact its snapshot.
  const pending = loadPendingRequestId(convId)
  if (pending && pending !== settledRequestId) return
  saveSnapshot(convId, messages, pending)
}

// The pending ID is claimed at send time, even before a delayed first flush.
// Each outgoing turn owns a writer. Stream updates preserve the identities
// of earlier messages. Reconciliation, a new preview or a reorder can change
// them, in which case the next save establishes a new full snapshot.
export function createStreamCache(clientRequestId: string) {
  let base: { convId: string; messages: Message[]; revision?: string } | undefined
  return (convId: string, messages: Message[]) => {
    // Missing storage or a settled/replaced turn revokes every write,
    // including the fallback after a rejected initial snapshot.
    if (isOwnerRuntime() || loadPendingRequestId(convId) !== clientRequestId) return
    if (base?.convId === convId && base.revision && activeRevision(convId) !== base.revision) return
    const saveFull = (revision?: string, snapshot = messages) =>
      saveSnapshot(convId, snapshot, clientRequestId, revision)
    const reply = messages[messages.length - 1]
    if (reply?.role !== 'agent' || !reply.clientRequestId) {
      base = undefined
      saveFull()
      return
    }
    const previous = base?.messages
    const last = previous?.[messages.length - 1]
    if (base?.convId === convId && previous && previous.length === messages.length
      && last?.id === reply.id && last.clientRequestId === reply.clientRequestId
      && previous.every((m, i) => i === previous.length - 1 || m === messages[i])) {
      if (base.revision) {
        const key = REPLY_KEY(convId, base.revision)
        const saved = writeCache(key, transcriptOnly(reply))
        if (activeRevision(convId) !== base.revision) writeCache(key, null)
        else if (!saved && !reply.isStreaming) saveFull()
      } else if (!reply.isStreaming) {
        // Retry rejected transcripts only at completion and during hydration.
        saveFull()
      }
      return
    }
    if (!reply.isStreaming) {
      base = undefined
      saveFull()
      return
    }
    const revision = generateId()
    const snapshot: CachedMessage[] = messages.slice()
    snapshot[snapshot.length - 1] = { ...reply, streamRevision: revision }
    const saved = saveFull(revision, snapshot)
    base = { convId, messages, revision: saved ? revision : undefined }
  }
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

// A response can arrive after the sending view has flushed and unmounted.
// Never touch another turn's writer, including one running in another tab.
export function withdrawCachedRequest(convId: string, clientRequestId: string) {
  const pending = loadPendingRequestId(convId)
  if (pending && pending !== clientRequestId) return
  const messages = readMessages(convId)
  if (messages?.some(message => message.clientRequestId === clientRequestId)) {
    saveSnapshot(convId, messages.filter(message => message.clientRequestId !== clientRequestId), pending)
  }
  clearPendingRequest(convId, clientRequestId)
}
