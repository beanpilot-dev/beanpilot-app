import { useEffect, useState } from 'react'
import { getGitHubStatus } from '../api/workspace'
import type { WorkspaceGitHubStatus } from '../api/contracts/workspace'
import { useMcpLedger } from '../hooks/useMcpLedger'
import { McpConnectionsPanel } from './McpConnectionsPanel'
import { t } from '../i18n'
import { WorkspaceHeader } from './WorkspaceHeader'

export function McpConnectionsPage({ standalone, onSignOut }: { standalone: boolean; onSignOut: () => void }) {
  const access = useMcpLedger(standalone, true)
  const [status, setStatus] = useState<WorkspaceGitHubStatus | null>(null)
  const [loading, setLoading] = useState(!standalone)

  useEffect(() => {
    if (standalone) return
    let cancelled = false
    void getGitHubStatus().then((result) => {
      if (!cancelled) setStatus(result)
    }).catch(() => {
      if (!cancelled) setStatus(null)
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [standalone])

  if (loading) return <div className="app-loading">{t('app.loading')}</div>

  const unavailable = access.check?.status !== 'denied' ? t('mcpConnections.disabled')
    : standalone ? t('owner.deniedHelp') : t('mcpConnections.unavailable')
  return <div className="workspace-home">
    <WorkspaceHeader page="mcp" standalone={standalone} connections={!access.disabled} onNavigate={(path) => window.location.assign(path)}
      onSignOut={onSignOut} />
    <main className="workspace-overview">
      {access.disabled
        ? <p role="status">{unavailable} <a href="/">{t('mcpConnections.backToOverview')}</a></p>
        : <McpConnectionsPanel standalone={standalone} status={status} access={access} detailed />}
    </main>
  </div>
}
