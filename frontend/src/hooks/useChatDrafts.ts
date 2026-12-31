import { useMemo } from 'react'

interface Draft {
  text: string
  rejected?: boolean
  reattach?: boolean
  requestId?: string
  pendingFiles: { name: string; path: string }[]
  uploading: boolean
  uploadFailed: boolean
}

const empty: Draft = { text: '', pendingFiles: [], uploading: false, uploadFailed: false }
interface Revision { workflow: string }
const none: Revision[] = []
export const revisionDraft = (conversation: string | null, workflow: string) => JSON.stringify([conversation, workflow])

// Each mounted workspace owns one store. Only the composer subscribes, so
// typing doesn't rerender the shell, history, or streaming timeline.
export function createChatDrafts() {
  const entries = new Map<string | null, Draft>()
  let previousFirstMessage: Draft | undefined
  const revisions = new Map<string, Revision[]>()
  const recover = (conversation: string | null) => conversation ? revisions.get(conversation) ?? none : none
  const listeners = new Set<() => void>()
  const refusals = new Set<(conversation: string, request: string) => void>()
  const notify = () => listeners.forEach((listener) => listener())
  const read = (id: string | null) => entries.get(id) ?? empty
  const discardRevision = (conversation: string, workflow: string) => {
    entries.delete(revisionDraft(conversation, workflow))
    const remaining = recover(conversation).filter(item => item.workflow !== workflow)
    if (remaining.length) revisions.set(conversation, remaining)
    else revisions.delete(conversation)
    notify()
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    read,
    recover,
    discardRevision,
    // Keep ownership in the workspace while the request is in flight. Any
    // edit (even typing and then clearing) or new submission replaces the
    // marker. Only the matching request may put its draft back.
    submit(id: string | null) {
      const submitted = entries.get(id)
      if (!submitted) return
      const marker = { ...empty }
      entries.set(id, marker)
      notify()
      return (result: 'done' | 'rejected' | 'textOnly', target = id, detached = false) => {
        const ownsSlot = entries.get(target) === marker
        const draft = result === 'textOnly'
          ? { ...empty, text: submitted.text, rejected: true, reattach: submitted.pendingFiles.length > 0 }
          : { ...submitted, rejected: true }
        if (detached && target === null && result !== 'done') {
          // A different New view may already be open. Never fill it silently.
          if (ownsSlot || !previousFirstMessage) previousFirstMessage = draft
          if (ownsSlot) entries.delete(target)
        } else {
          if (!ownsSlot) return
          if (result === 'done') entries.delete(target)
          else entries.set(target, draft)
        }
        notify()
      }
    },
    subscribeRefusals(listener: (conversation: string, request: string) => void) {
      refusals.add(listener)
      return () => { refusals.delete(listener) }
    },
    withdraw(conversation: string, request: string) {
      refusals.forEach(listener => listener(conversation, request))
    },
    // A failed first send has no conversation ID. An explicit New must
    // free the single composer without losing the text or its upload refs.
    setAsideRejected() {
      const current = entries.get(null)
      if (!current?.rejected || current.uploading) return
      previousFirstMessage = current
      entries.delete(null)
      notify()
    },
    hasPreviousDraft: () => !!previousFirstMessage && !entries.has(null),
    restorePreviousDraft() {
      if (!previousFirstMessage || entries.has(null)) return
      entries.set(null, previousFirstMessage)
      previousFirstMessage = undefined
      notify()
    },
    discardPreviousDraft() {
      previousFirstMessage = undefined
      notify()
    },
    // Superseding a preview and accepting a chat request are separate
    // operations. Only the latter establishes delivery of the user's text.
    stageRevision(conversation: string, workflow: string, text: string, requestId?: string) {
      entries.set(revisionDraft(conversation, workflow), { ...empty, text, requestId })
      revisions.set(conversation, [...recover(conversation).filter(item => item.workflow !== workflow), { workflow }])
      notify()
    },
    accepted(conversation: string, requestId: string | null | undefined) {
      if (!requestId) return
      const item = recover(conversation).find(entry => read(revisionDraft(conversation, entry.workflow)).requestId === requestId)
      if (item) discardRevision(conversation, item.workflow)
    },
    update(id: string | null, patch: Partial<Draft>) {
      // Editing creates a new revision. A late acknowledgment must never
      // discard a user's more recent edits.
      const next = { ...read(id), ...patch, requestId: undefined }
      if (next.text || next.pendingFiles.length || next.uploading || next.uploadFailed) entries.set(id, next)
      else entries.delete(id)
      notify()
    },
    clear(id: string | null) {
      if (entries.delete(id)) notify()
    },
    assignConversation(id: string) {
      const draft = entries.get(null)
      if (!draft) return
      entries.delete(null)
      entries.set(id, draft)
      notify()
    },
  }
}

export type ChatDrafts = ReturnType<typeof createChatDrafts>

export function useChatDrafts(userId: string, bindingKey: string | null) {
  return useMemo(createChatDrafts, [userId, bindingKey])
}
