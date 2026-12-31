import { useEffect, useMemo, useState } from 'react'
import type { WorkspaceGitHubStatus } from '../api/contracts/workspace'
import { canReadGuide, getAccess, type LedgerStatus } from '../api/ledger-access'
import { useGuideCache } from '../hooks/useGuideCache'
import type { LedgerAccess } from '../hooks/useMcpLedger'
import { t } from '../i18n'
import { GuideHelp } from './GuideHelp'
import { LedgerMemory, type GuideChat } from './LedgerMemory'

interface Props {
  standalone: boolean
  status: WorkspaceGitHubStatus | null
  access: LedgerAccess
  chat?: GuideChat
  onBackToOverview: () => void
}

// A cached document can only be reused after checking this owner's current
// management grant. MCP availability determines the optional help, not access.
export function useGuideAccess(standalone: boolean, status: WorkspaceGitHubStatus | null) {
  const cache = useGuideCache()
  const [attempt, setAttempt] = useState(0)
  const connected = standalone || (status?.workspace.integration_status === 'ready'
    && !!status.repository && status.repository.reserved !== false && status.ledger_snapshot?.setup_status === 'completed'
    && status.github_check?.status === 'healthy')
  const request = useMemo(() => Symbol(), [standalone, connected, attempt, status?.workspace.id, status?.access_id,
    status?.repository?.id, status?.repository?.full_name, status?.repository?.default_branch,
    status?.ledger_snapshot?.entry_path])
  const [result, setResult] = useState<{ request: symbol; ledger: LedgerStatus | null }>()
  useEffect(() => {
    if (!connected) return
    const controller = new AbortController()
    const { signal } = controller
    queueMicrotask(async () => {
      if (signal.aborted) return
      const ledger = await getAccess(signal).catch(() => null)
      if (!signal.aborted) setResult({ request, ledger })
    })
    return () => controller.abort()
  }, [connected, request])

  const ledger = result?.request === request ? result.ledger : undefined
  const checking = connected && ledger === undefined
  const readable = ledger && canReadGuide(ledger) && (standalone
    ? ledger.kind === 'local' || ledger.kind === 'ssh'
    : ledger.kind === 'github' && ledger.repository === status?.repository?.full_name
      && ledger.entry_path === status?.ledger_snapshot?.entry_path
      && (!status?.repository?.default_branch || ledger.branch === status.repository.default_branch))
  useEffect(() => {
    if (!checking && !readable) cache?.clear()
  }, [cache, checking, readable])
  return {
    ledger: readable ? ledger : undefined,
    checking,
    disabled: ledger?.management_enabled === false,
    retry: ledger === null ? () => setAttempt(n => n + 1) : undefined,
  }
}

export function LedgerGuidePage({ standalone, status, access, chat, onBackToOverview }: Props) {
  const { ledger, checking, disabled, retry } = useGuideAccess(standalone, status)
  const mcp = !access.checking && !access.disabled && access.ledger
  const showHelp = mcp && mcp.status === 'ready' && mcp.management_enabled !== false && mcp.binding
    && mcp.binding.branch === ledger?.branch
    && (standalone || mcp.binding.source_id === status?.repository?.id)
    && (mcp.capabilities.oauth || mcp.capabilities.developer_token)
    && mcp.capabilities.scopes.includes('ledger:read')
    && mcp.capabilities.scopes.includes('ledger:propose')
    && mcp.capabilities.tools.includes('prepare_guide_change')
  return <div className="workspace-home">
    <main className="workspace-overview">
      {ledger ?
        <LedgerMemory key={JSON.stringify([ledger.access_id, ledger.guide_binding])} chat={chat}
          binding={ledger.guide_binding ?? undefined} csrf={ledger.csrf_token} readOnly={ledger.validation !== 'CLEAN'}
          path={ledger.sidecar_write_dir ? `${ledger.sidecar_write_dir}/LEDGER.md` : undefined}
          help={showHelp && <GuideHelp branch={ledger.branch} />} />
      : <>
        <div className="workspace-overview__heading"><h1>{t('guide.title')}</h1></div>
        {checking ? <p role="status">{t('app.loading')}</p> : <div className="ledger-guide-unavailable">
          <p role="status">{disabled ? t('guide.disabled') : t('guide.error')}</p>
          {retry && <button className="model-link" type="button" onClick={retry}>
            {t('guide.retry')}
          </button>}
          <button className="model-link" type="button" onClick={onBackToOverview}>{t('overview.returnToOverview')}</button>
        </div>}
      </>}
    </main>
  </div>
}
