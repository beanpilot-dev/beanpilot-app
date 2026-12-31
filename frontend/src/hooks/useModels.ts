import { useEffect, useRef, useState } from 'react'
import { getModels, modelFailure, type ModelSettings } from '../api/models'

interface Loaded {
  id: string | null
  data: ModelSettings | null
  refreshing?: boolean
  error?: string
}

export function useModels(enabled: boolean, conversationId: string | null, view: 'chat' | 'settings' = 'chat') {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [generation, setGeneration] = useState(0)
  useEffect(() => {
    if (!enabled) {
      setLoaded(null)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    void Promise.resolve().then(async () => {
      if (signal.aborted) return
      try {
        const data = await getModels(conversationId, signal, view)
        if (!signal.aborted) setLoaded({ id: conversationId, data })
      } catch (error) {
        if (!signal.aborted) setLoaded({ id: conversationId, data: null, error: modelFailure(error) })
      }
    })
    return () => controller.abort()
  }, [enabled, conversationId, generation, view])
  const current = enabled && loaded?.id === conversationId ? loaded : null
  return {
    settings: current?.data ?? null,
    refreshing: current?.refreshing === true,
    error: current?.error,
    refresh() {
      // Only a disabled settings form can display its previous recipient.
      // Sending a chat must always wait for a fresh selection.
      setLoaded(view === 'settings' && current?.data ? { ...current, refreshing: true } : null)
      setGeneration(value => value + 1)
    },
  }
}

export function useModelMutation() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const active = useRef<AbortController | null>(null)
  useEffect(() => {
    const stop = () => {
      active.current?.abort()
      setBusy(false)
    }
    window.addEventListener('pagehide', stop)
    return () => {
      window.removeEventListener('pagehide', stop)
      active.current?.abort()
    }
  }, [])
  return {
    busy,
    error,
    async run(action: (signal: AbortSignal) => Promise<void>, complete: () => void) {
      if (active.current) return
      const controller = new AbortController()
      active.current = controller
      setBusy(true)
      setError('')
      try {
        await action(controller.signal)
        if (!controller.signal.aborted) complete()
      } catch (error) {
        if (!controller.signal.aborted) setError(modelFailure(error))
      } finally {
        if (!controller.signal.aborted) setBusy(false)
        active.current = null
      }
    },
  }
}
