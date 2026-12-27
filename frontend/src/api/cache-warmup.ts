import { isOwnerRuntime } from '../runtime'
import { apiFetch, BASE } from './http'

const CACHE_WARMUP_COOLDOWN_MS = 30_000

const CACHE_WARMUP_DEBOUNCE_MS = 500

let cacheWarmupInFlight = false

let cacheWarmupLastStarted = 0

let cacheWarmupTimer: number | null = null

export function triggerCacheWarmup(): void {
  if (isOwnerRuntime()) return
  const now = Date.now()
  if (cacheWarmupInFlight || now - cacheWarmupLastStarted < CACHE_WARMUP_COOLDOWN_MS) {
    return
  }
  if (cacheWarmupTimer !== null) {
    window.clearTimeout(cacheWarmupTimer)
  }
  cacheWarmupTimer = window.setTimeout(() => {
    cacheWarmupTimer = null
    const startedAt = Date.now()
    if (cacheWarmupInFlight || startedAt - cacheWarmupLastStarted < CACHE_WARMUP_COOLDOWN_MS) {
      return
    }
    cacheWarmupInFlight = true
    cacheWarmupLastStarted = startedAt
    apiFetch(`${BASE}/agent/cache/warmup`, {
      method: 'POST',
      credentials: 'include',
    })
      .catch(() => undefined)
      .finally(() => {
        cacheWarmupInFlight = false
      })
  }, CACHE_WARMUP_DEBOUNCE_MS)
}
