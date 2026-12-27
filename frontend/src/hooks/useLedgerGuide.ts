import { useEffect, useRef, useState } from 'react'
import { fetchGuide, grantFor, saveGuideConsent, type GuideClient, type GuideConsent, type GuideMode, type GuideState } from '../api/guide'

interface Loaded { id: string | null; model?: string | null; data: GuideState | null }

export function useLedgerGuide(enabled: boolean, id: string | null, model?: string | null) {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [generation, setGeneration] = useState(0)
  const [conflict, setConflict] = useState(false)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const [local, setLocal] = useState<{ id: string | null; consent: GuideConsent } | null>(null)
  const mutation = useRef<AbortController | null>(null)
  useEffect(() => {
    setFailed(false)
    setSaving(false)
    if (!enabled) { setLoaded(null); return }
    const controller = new AbortController()
    const { signal } = controller
    // A slow guide preflight must not prevent ordinary bookkeeping.
    const timer = window.setTimeout(() => {
      controller.abort()
      setLoaded({ id, model, data: null })
      setLocal(null)
    }, 3500)
    // Identifiers are checked again by the server before dispatch.
    void fetchGuide(id, signal).then(data => {
      if (signal.aborted) return
      setLoaded({ id, model, data })
      setLocal(current => current && current.id === id && data.state === 'available' &&
        current.consent.binding === data.binding && current.consent.model_id === data.model_id &&
        current.consent.digest === data.digest ? current : null)
    }, () => {
      if (!signal.aborted) { setLoaded({ id, model, data: null }); setLocal(null) }
    }).finally(() => window.clearTimeout(timer))
    return () => {
      window.clearTimeout(timer)
      controller.abort()
      mutation.current?.abort()
      mutation.current = null
    }
  }, [enabled, id, model, generation])
  useEffect(() => {
    setConflict(false)
    setLocal(current => current?.id === id ? current : null)
  }, [id])
  const ready = enabled && loaded?.id === id && loaded.model === model
  const data = ready ? loaded.data : null
  const supported = data?.state === 'available' || data?.state === 'absent'
  const compatible = model === undefined || model === data?.model_id
  const mode: GuideMode = !compatible || !grantFor(data, 'session') ? 'off'
    : data?.remembered ? 'always' : local?.id === id ? 'session' : 'off'
  const client: GuideClient | undefined = supported && compatible && data
    ? { csrf: data.csrf_token, consent: grantFor(data, mode)?.consent } : undefined

  function refresh() {
    setLoaded(null)
    setGeneration(v => v + 1)
  }

  async function choose(next: GuideMode) {
    if (!data || mutation.current || (!compatible && next !== 'off')) return false
    const grant = grantFor(data, 'session')
    if (next !== 'off' && !grant) return false
    const controller = new AbortController()
    mutation.current = controller
    setFailed(false)
    setSaving(true)
    try {
      if ((next === 'always') !== data.remembered) {
        await saveGuideConsent(id, data, next === 'always', controller.signal)
        if (controller.signal.aborted) return false
        setLoaded({ id, model, data: { ...data, remembered: next === 'always' } })
      }
      setLocal(next === 'session' && grant ? { id, consent: grant.consent } : null)
      setConflict(false)
      return true
    } catch {
      if (!controller.signal.aborted) setFailed(true)
      return false
    } finally {
      if (mutation.current === controller) {
        mutation.current = null
        setSaving(false)
      }
    }
  }

  return {
    data, client, mode, saving, failed, compatible, conflict, choose, refresh,
    loading: enabled && !ready,
    unavailable: ready && (!data || !compatible || data.state === 'rejected' || data.state === 'unsupported'),
    dismissConflict: () => setConflict(false),
    invalidate() {
      setConflict(true)
      setLocal(null)
      refresh()
    },
    assignConversation(createdId: string) {
      setLocal(current => current && current.id === null ? { ...current, id: createdId } : null)
    },
  }
}

export type LedgerGuide = ReturnType<typeof useLedgerGuide>
