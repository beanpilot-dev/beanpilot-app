import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react'
import { parseToolDetail, readToolDetails, type ToolDetail } from '../api/tool-details'
import type { AgentRunActivity, AgentRunSummary } from '../api/contracts/chat'
import { isGuest, isOwnerRuntime } from '../runtime'
import { hasStoredToolDetail } from './chat-utils'
import type { Message } from './chat-state'

type LiveCall = ToolDetail & { observed: AgentRunActivity[] }
const empty: readonly LiveCall[] = []

// Standalone deliberately omits public tool steps from history when saving is
// disabled or unavailable. The stream already delivered the matching events.
// Fill just the presentation, without changing the trace in the transcript.
export function withObservedActivities(trace: AgentRunSummary | undefined, calls: readonly LiveCall[]) {
  if (!trace || !calls.length || trace.activities?.some(item => item.category === 'tool')) return trace
  const observed = calls.flatMap(call => call.run_id === trace.id ? call.observed : [])
  return observed.length ? { ...trace, activities: [...trace.activities ?? [], ...observed] } : trace
}

// One private feed per mounted chat. No tool payload ever becomes a Message,
// conversation snapshot, recovery cache entry or outgoing chat turn.
export function createToolFeed() {
  const listeners = new Set<() => void>()
  const runs = new Map<string, readonly LiveCall[]>()
  let owner: string | null = null
  function clear() {
    owner = null
    runs.clear()
    listeners.forEach(notify => notify())
  }
  return {
    clear,
    subscribe(notify: () => void) {
      listeners.add(notify)
      return () => { listeners.delete(notify) }
    },
    get(conversation?: string, run?: string) {
      return (!conversation || conversation === owner) && run ? runs.get(run) ?? empty : empty
    },
    record(conversation: string | null, frame: unknown, activities: readonly AgentRunActivity[] = []) {
      if (!conversation || isGuest() || (owner && owner !== conversation)) return
      const call = parseToolDetail(frame)
      if (!call) return
      const previous = runs.get(call.run_id) ?? empty
      if (previous.length >= 32 || previous.some(item =>
        item.start_sequence === call.start_sequence || item.end_sequence === call.end_sequence)) return
      owner = conversation
      const observed = activities.filter(row => row.run_id === call.run_id && row.category === 'tool'
        && row.visibility !== 'internal' && (row.sequence === call.start_sequence || row.sequence === call.end_sequence))
      runs.set(call.run_id, [...previous, { ...call, observed }])
      if (runs.size > 20) runs.delete(runs.keys().next().value!)
      listeners.forEach(notify => notify())
    },
  }
}

export const ToolFeed = createContext<ReturnType<typeof createToolFeed> | null>(null)
const noopSubscribe = () => () => {}

export function useToolDetails({ trace, storedToolRun }: Message, open: boolean) {
  const feed = useContext(ToolFeed)
  const archived = trace ? undefined : storedToolRun
  const conversation = (trace ?? archived)?.conversation_id
  const run = (trace ?? archived)?.id
  const live = useSyncExternalStore(trace && feed ? feed.subscribe : noopSubscribe,
    () => trace && feed ? feed.get(conversation, run) : empty, () => empty)
  const [history, setHistory] = useState<{ key: string; calls?: ToolDetail[] }>()
  const key = `${conversation}/${run}`
  const loaded = history?.key === key ? history : undefined
  // Only a committed pair has a history marker. Hosted, legacy and live-only
  // runs must never issue a speculative history request.
  const needed = open && !!feed && !loaded && isOwnerRuntime() && !isGuest() && (!!archived || trace?.activities?.some(row =>
    hasStoredToolDetail(row, run) && !live.some(call => call.end_sequence === row.sequence)))
  useEffect(() => {
    if (!needed || !conversation || !run) return
    const request = new AbortController()
    void readToolDetails(conversation, run, request.signal).then(calls => {
      if (!request.signal.aborted) setHistory({ key, calls })
    }, () => {
      if (!request.signal.aborted) setHistory({ key })
    })
    return () => request.abort()
  }, [needed, conversation, run, key])
  return {
    trace: withObservedActivities(trace, live),
    calls: loaded?.calls ? [...live, ...loaded.calls] : live,
    loading: needed,
    error: !!loaded && !loaded.calls?.length,
    retry: () => setHistory(undefined),
  }
}
