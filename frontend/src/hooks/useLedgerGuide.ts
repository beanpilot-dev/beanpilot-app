import { useEffect, useState } from 'react'
import { fetchGuide, type GuideState } from '../api/guide'

interface Loaded { id: string | null; model?: string | null; data: GuideState | null }

// Only negotiate runtime support. The server resolves the latest ledger
// preferences for each turn, independently of the selected model.
export function useLedgerGuide(enabled: boolean, id: string | null, model?: string | null) {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [generation, setGeneration] = useState(0)
  const [conflict, setConflict] = useState(false)
  useEffect(() => {
    if (!enabled) { setLoaded(null); return }
    const controller = new AbortController()
    const { signal } = controller
    const timer = window.setTimeout(() => {
      controller.abort()
      setLoaded({ id, model, data: null })
    }, 3500)
    void fetchGuide(id, signal).then(data => {
      if (!signal.aborted) setLoaded({ id, model, data })
    }, () => {
      if (!signal.aborted) setLoaded({ id, model, data: null })
    }).finally(() => window.clearTimeout(timer))
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [enabled, id, model, generation])
  useEffect(() => { setConflict(false) }, [id])
  const ready = enabled && loaded?.id === id && loaded.model === model
  const data = ready ? loaded.data : null
  const supported = data?.state === 'available'
  function refresh() {
    setLoaded(null)
    setGeneration(v => v + 1)
  }

  return {
    data, client: supported ? { csrf: data.csrf_token, choice: data.choice, binding: data.binding } : undefined,
    conflict, refresh, loading: enabled && !ready, unavailable: ready && !supported,
    dismissConflict: () => setConflict(false),
    invalidate() { setConflict(true); refresh() },
  }
}

export type LedgerGuide = ReturnType<typeof useLedgerGuide>
