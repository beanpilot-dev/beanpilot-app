import { useCallback, useEffect, useRef, useState } from 'react'
import { getApprovalSummary } from '../api/approvals'
import type { ApprovalScope, ApprovalSummary } from '../api/contracts/approvals'
import { ApiResponseError } from '../api/http'

// MCP detail has a target, but no cross-source revision. Every scoped read
// must agree with the first authorized read and the mounted workspace.
type Target = Pick<ApprovalScope, 'repository_id' | 'branch'> & { revision?: string }
export type AcceptScope = (target: Target | null) => boolean
export function createApprovalGuard(
  repository: string | undefined, branch: string | null | undefined, reset: (next: Target | null) => void,
): AcceptScope {
  let observed: Target | undefined
  let stale = false
  return target => {
    if (stale) return false
    if (!target && !observed) return false
    if (!target || (repository && repository !== target.repository_id) || (branch && branch !== target.branch)
      || (observed && (observed.repository_id !== target.repository_id || observed.branch !== target.branch
        || (observed.revision && target.revision && observed.revision !== target.revision)))) {
      stale = true
      reset(target)
      return false
    }
    if (!observed || target.revision) observed = target
    return true
  }
}

export interface ApprovalIndicator {
  acceptScope?: AcceptScope
  summary?: ApprovalSummary | null
  refreshing: boolean
  visible: boolean
  refresh: () => void
  revision: number
}

// Browser focus and visibility events often arrive together, particularly on
// phones. Invalidate once and stop timers/reads while the tab is hidden.
export function useApprovalRefresh(enabled: boolean) {
  const [revision, setRevision] = useState(0)
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || !document.hidden)
  const timer = useRef<number>()
  const refresh = useCallback(() => {
    if (timer.current !== undefined) return
    timer.current = window.setTimeout(() => {
      timer.current = undefined
      setRevision(value => value + 1)
    }, 60)
  }, [])
  useEffect(() => {
    if (!enabled) return
    let restoredAt = 0
    const onVisibility = () => {
      if (!document.hidden) restoredAt = Date.now()
      setVisible(!document.hidden)
    }
    const onFocus = () => {
      if (!document.hidden && Date.now() - restoredAt > 250) refresh()
    }
    onVisibility()
    window.addEventListener('focus', onFocus)
    window.addEventListener('online', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearTimeout(timer.current)
      timer.current = undefined
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('online', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [enabled, refresh])
  return { revision, refresh, visible: enabled && visible }
}

export function useApprovalSummary(scope: string | null, inInbox: boolean, acceptScope?: AcceptScope): ApprovalIndicator | undefined {
  const { revision, refresh, visible } = useApprovalRefresh(!!scope)
  const [result, setResult] = useState<{ scope: string; summary: ApprovalSummary | null }>()
  const [refreshing, setRefreshing] = useState(false)

  useEffect(() => {
    if (!scope || !visible) setResult(undefined)
    if (!visible || !scope) return
    const controller = new AbortController()
    let timer: number | undefined
    setRefreshing(true)
    const finish = (summary: ApprovalSummary | null) => {
      if (controller.signal.aborted) return
      if (summary && acceptScope && !acceptScope(summary.scope)) summary = null
      setRefreshing(false)
      setResult({ scope, summary })
      const expiry = summary?.next_expiry ? Date.parse(summary.next_expiry) - Date.parse(summary.now) : Infinity
      timer = window.setTimeout(refresh, Math.max(1000, Math.min(60_000, expiry + 100)))
    }
    queueMicrotask(() => {
      if (!controller.signal.aborted) void getApprovalSummary(controller.signal).then(finish, reason => {
        if (!controller.signal.aborted && reason instanceof ApiResponseError
          && [401, 403, 404].includes(reason.status)) acceptScope?.(null)
        finish(null)
      })
    })
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [scope, revision, visible, refresh, inInbox, acceptScope])

  if (!scope) return
  return { summary: visible && result?.scope === scope ? result.summary : undefined,
    refresh, refreshing, visible, revision, acceptScope }
}
