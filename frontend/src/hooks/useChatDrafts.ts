import { useMemo } from 'react'

interface Draft {
  text: string
  pendingFiles: { name: string; path: string }[]
  uploading: boolean
  uploadFailed: boolean
}

const empty: Draft = { text: '', pendingFiles: [], uploading: false, uploadFailed: false }

// Each mounted workspace owns one store. Only the composer subscribes, so
// typing doesn't rerender the shell, history, or streaming timeline.
export function createChatDrafts() {
  const entries = new Map<string | null, Draft>()
  const listeners = new Set<() => void>()
  const notify = () => listeners.forEach((listener) => listener())
  const read = (id: string | null) => entries.get(id) ?? empty

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    read,
    update(id: string | null, patch: Partial<Draft>) {
      const next = { ...read(id), ...patch }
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
