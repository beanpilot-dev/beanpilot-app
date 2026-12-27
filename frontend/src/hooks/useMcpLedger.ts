import { useEffect, useState } from 'react'
import { getStandaloneWorkspace } from '../api/app'
import { getMcpLedger } from '../api/mcp'
import { ApiResponseError } from '../api/http'
import type { McpCapabilities, McpConnectionSummary, McpLedger } from '../api/contracts/mcp'
import type { StandaloneWorkspace } from '../api/contracts/app'

type LedgerState = {
  ledger?: McpLedger
  check?: StandaloneWorkspace | { status: 'failed' | 'denied' }
  disabled?: boolean
}

export function connectionMatches(ledger: McpLedger, connection: McpConnectionSummary): boolean {
  const binding = ledger.binding
  if (!binding || connection.status !== 'active') return false
  // Hosted connections can target a verified branch other than the repository default.
  if (connection.repository_id) return connection.repository_id === binding.source_id
  return connection.branch === binding.branch
    && connection.binding?.source_id === binding.source_id
    && connection.binding.branch === binding.branch
    && connection.binding.config_version === binding.config_version
}

export function canPropose(capabilities: McpCapabilities): boolean {
  return capabilities.scopes.includes('ledger:propose') && capabilities.tools.includes('prepare_change_set')
}

export async function loadMcpLedger(standalone: boolean, signal: AbortSignal, canManageConnections = true): Promise<LedgerState> {
  if (!canManageConnections) {
    return { disabled: true, check: standalone ? await getStandaloneWorkspace(signal) : undefined }
  }
  try {
    const ledger = await getMcpLedger(signal)
    const { status, binding, request_id } = ledger
    if (standalone && (status === 'unavailable' || !binding)) throw new Error('Invalid standalone binding')
    return {
      ledger,
      check: status !== 'unavailable' && binding ? { status, branch: binding.branch, request_id } : undefined,
    }
  } catch (error) {
    if (signal.aborted) throw error
    if (error instanceof ApiResponseError && error.status === 404) {
      // With MCP disabled the owner must still be able to diagnose the configured ledger.
      const check = standalone ? await getStandaloneWorkspace(signal) : undefined
      return { check, disabled: true }
    }
    throw error
  }
}

export function useMcpLedger(standalone: boolean, enabled: boolean, source?: string, canManageConnections = true) {
  const [state, setState] = useState<LedgerState>({})
  const [checking, setChecking] = useState(enabled)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    const { signal } = controller
    setChecking(true)
    void Promise.resolve().then(async () => {
      if (signal.aborted) return
      try {
        const next = await loadMcpLedger(standalone, signal, canManageConnections)
        if (!signal.aborted) setState(next)
      } catch (error) {
        const denied = error instanceof ApiResponseError && [401, 403].includes(error.status)
        if (!signal.aborted) setState({ check: { status: denied ? 'denied' : 'failed' } })
      } finally {
        if (!signal.aborted) setChecking(false)
      }
    })
    return () => controller.abort()
  }, [standalone, enabled, source, canManageConnections, attempt])
  return {
    ...state,
    checking,
    disabled: !enabled || !canManageConnections || Boolean(state.disabled) || state.check?.status === 'denied',
    refresh: () => setAttempt(value => value + 1),
  }
}

export type LedgerAccess = ReturnType<typeof useMcpLedger>
