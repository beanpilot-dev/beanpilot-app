import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { fetchGuideDocument, guideCsrf, type GuideDocument } from '../api/guide'
import { ApprovalActivity } from './useApprovalActivity'

const lifetimeMs = 30_000

// One reading snapshot per mounted workspace. The server's fingerprint also
// changes on a management revoke/regrant, even if the repository stays put.
export function createGuideCache() {
  let snapshot: Omit<GuideDocument, 'csrf_token'> | undefined
  let expires = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let generation = 0
  function clear() {
    generation++
    snapshot = undefined
    clearTimeout(timer)
  }
  return {
    clear,
    read(binding?: string, csrf?: string) {
      if (!binding || snapshot?.binding !== binding || Date.now() >= expires) return
      return { ...snapshot, csrf_token: guideCsrf(csrf) }
    },
    async load(binding: string | undefined, signal: AbortSignal) {
      clear()
      const current = generation
      const doc = await fetchGuideDocument(signal)
      if (signal.aborted || current !== generation || (binding && binding !== doc.binding)) {
        throw new Error('guide_unavailable')
      }
      if (binding && /^[0-9a-f]{64}$/.test(binding) && doc.state !== 'rejected') {
        const { state, head_sha, text, editable } = doc
        snapshot = { state, head_sha, text, editable, binding }
        expires = Date.now() + lifetimeMs
        timer = setTimeout(clear, lifetimeMs)
      }
      return doc
    },
  }
}

const GuideCache = createContext<ReturnType<typeof createGuideCache> | null>(null)

export function GuideCacheProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const [cache] = useState(createGuideCache)
  const activity = useContext(ApprovalActivity)
  useEffect(() => {
    if (!enabled) return
    const unsubscribe = activity?.subscribe(decision => {
      if (decision?.source === 'mcp') cache.clear()
    })
    window.addEventListener('pagehide', cache.clear)
    return () => {
      unsubscribe?.()
      window.removeEventListener('pagehide', cache.clear)
      cache.clear()
    }
  }, [enabled, activity, cache])
  return <GuideCache.Provider value={enabled ? cache : null}>{children}</GuideCache.Provider>
}

export function useGuideCache() {
  return useContext(GuideCache)
}
