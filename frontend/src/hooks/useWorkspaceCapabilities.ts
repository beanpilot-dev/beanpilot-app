import { useCallback, useEffect, useState } from 'react'
import { ApiResponseError } from '../api/http'
import { getWorkspaceCapabilities } from '../api/app'
import type { WorkspaceCapabilities } from '../api/contracts/app'

interface Loaded {
  userId: string
  standalone: boolean
  capabilities: WorkspaceCapabilities | null
}

export function useWorkspaceCapabilities(sessionUserId: string, standalone: boolean) {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void Promise.resolve().then(async () => {
      if (signal.aborted) return
      try {
        const capabilities = await getWorkspaceCapabilities(standalone, signal)
        if (!signal.aborted) setLoaded({ userId: sessionUserId, standalone, capabilities })
      } catch (error) {
        // Keep a previously authorized shell during a transient refresh failure.
        // Chat and key changes each require a fresh selection or revision check.
        const transient = error instanceof TypeError || (error instanceof ApiResponseError && error.status >= 500)
        if (!signal.aborted) setLoaded(previous =>
          transient && previous?.userId === sessionUserId && previous.standalone === standalone
            ? previous : { userId: sessionUserId, standalone, capabilities: null })
      }
    })
    return () => controller.abort()
  }, [sessionUserId, standalone, attempt])
  const current = loaded?.userId === sessionUserId && loaded.standalone === standalone ? loaded : null
  const retry = useCallback(() => {
    setLoaded(null)
    setAttempt(value => value + 1)
  }, [])
  return {
    capabilities: current?.capabilities ?? null,
    error: current?.capabilities === null,
    // Keep the mounted workspace and its unsent drafts while refreshing.
    refresh() { setAttempt(value => value + 1) },
    retry,
  }
}
