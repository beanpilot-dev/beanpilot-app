import { createContext, useContext, useState, useSyncExternalStore } from 'react'
import type { ApprovalSource } from '../api/contracts/approvals'

export interface ApprovalDecision {
  source: ApprovalSource
  id: string
  conversationId?: string | null
  origin: 'inline' | 'detail' | 'status' | 'history'
}

type Listener = (settled?: ApprovalDecision) => void

// Shared only within one authenticated workspace. An in-flight POST can
// outlive the card that sent it. Never replay it from another entry point.
export function createApprovalActivity(refresh?: () => void) {
  const posting = new Set<string>()
  const listeners = new Set<Listener>()
  const notify = (decision: ApprovalDecision) => listeners.forEach(listener => listener(decision))
  return {
    refresh,
    notify,
    subscribe(listener: Listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    busy: (key: string) => posting.has(key),
    begin(decision: ApprovalDecision) {
      const key = decision.source + '/' + decision.id
      if (posting.has(key)) return null
      posting.add(key)
      listeners.forEach(listener => listener())
      return () => {
        posting.delete(key)
        notify(decision)
      }
    },
  }
}

export const ApprovalActivity = createContext<ReturnType<typeof createApprovalActivity> | null>(null)

export function useApprovalActivity(source: ApprovalSource, id: string | null) {
  const workspace = useContext(ApprovalActivity)
  const [local] = useState(createApprovalActivity)
  const activity = workspace ?? local
  const getSnapshot = () => !!id && activity.busy(source + '/' + id)
  const busy = useSyncExternalStore(activity.subscribe, getSnapshot, getSnapshot)
  return { busy, activity }
}
