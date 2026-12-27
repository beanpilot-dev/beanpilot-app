import type { GuideChat } from './LedgerMemory'
import type { WorkspaceGitHubStatus } from '../api/contracts/workspace'
import type { LedgerAccess } from '../hooks/useMcpLedger'
import { McpConnectionsPanel } from './McpConnectionsPanel'
import { t } from '../i18n'

interface Props {
  standalone: boolean
  status: WorkspaceGitHubStatus | null
  guideChat?: GuideChat
  access: LedgerAccess
  onBackToOverview: () => void
}

export function McpConnectionsPage({ standalone, status, access, guideChat, onBackToOverview }: Props) {
  const unavailable = access.check?.status !== 'denied' ? t('mcpConnections.disabled')
    : standalone ? t('owner.deniedHelp') : t('mcpConnections.unavailable')
  return <div className="workspace-home">
    <main className="workspace-overview">
      {access.disabled
        ? <p role="status">{unavailable} <button type="button" className="mcp-management__overview-link"
            onClick={onBackToOverview}>{t('mcpConnections.backToOverview')}</button></p>
        : <McpConnectionsPanel guideChat={guideChat} standalone={standalone} status={status} access={access} onBackToOverview={onBackToOverview} />}
    </main>
  </div>
}
