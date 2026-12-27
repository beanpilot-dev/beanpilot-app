import { LedgerMemory, type GuideChat } from './LedgerMemory'
import { GuideHelp } from './GuideHelp'
import { FormEvent, useCallback, useEffect, useRef, useState } from 'react'
import { Check, Copy, KeyRound, Plus, RefreshCw, Trash2, Pencil, MoreHorizontal, Ban } from 'lucide-react'
import { createMcpConnection, getMcpConnections, revokeMcpConnection, renameMcpConnection, deleteMcpConnection } from '../api/mcp'
import type { McpConnectionSummary } from '../api/contracts/mcp'
import type { WorkspaceGitHubStatus } from '../api/contracts/workspace'
import { t } from '../i18n'
import { canPropose, connectionMatches, type LedgerAccess } from '../hooks/useMcpLedger'
import { McpAccessContent } from './McpAccessContent'
import { McpConnectionDialog } from './McpConnectionDialog'

interface Props {
  status: WorkspaceGitHubStatus | null
  standalone?: boolean
  guideChat?: GuideChat
  access: LedgerAccess
  onBackToOverview?: () => void
}

export function isMcpManagementReady(status: WorkspaceGitHubStatus | null): boolean {
  return status?.workspace.integration_status === 'ready'
    && status.github_check?.status === 'healthy'
    && status.ledger_snapshot?.setup_status === 'completed'
    && status.ledger_snapshot.validation_status === 'valid'
}

export function getConnectionRepositoryName(connection: McpConnectionSummary, status: WorkspaceGitHubStatus | null): string | null {
  if (connection.binding && !connection.repository_id) return t('owner.ledger')
  return connection.repository_id && connection.repository_id === status?.repository?.id
    ? status.repository.full_name
    : null
}

export async function copyEndpointToClipboard(endpoint: string): Promise<boolean> {
  if (!navigator.clipboard?.writeText) return false
  await navigator.clipboard.writeText(endpoint)
  return true
}

export function McpConnectionsPanel({ status, standalone, access, guideChat, onBackToOverview }: Props) {
  const detailed = Boolean(onBackToOverview)
  const [accessConnection, setAccessConnection] = useState<McpConnectionSummary | null>(null)
  const [connections, setConnections] = useState<McpConnectionSummary[]>([])
  const [csrfToken, setCsrfToken] = useState('')
  const [label, setLabel] = useState('')
  const [dialog, setDialog] = useState<{ mode: 'create' | 'rename' | 'revoke' | 'delete'; connection?: McpConnectionSummary } | null>(null)
  const [dialogError, setDialogError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [listError, setListError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [manualCopyId, setManualCopyId] = useState<string | null>(null)
  const manualCopyInput = useRef<HTMLInputElement>(null)
  const dialogTrigger = useRef<HTMLElement | null>(null)
  const createButton = useRef<HTMLButtonElement>(null)
  const githubReady = standalone || isMcpManagementReady(status)
  const { ledger, checking } = access
  const ready = githubReady && !checking && ledger?.status === 'ready'
    && ledger.capabilities.scopes.includes('ledger:read')
    && (ledger.capabilities.developer_token || ledger.capabilities.oauth)
  const repositoryName = standalone ? t('owner.ledger') : status?.repository?.full_name
  const generation = useRef(0)

  const reload = useCallback(async () => {
    const current = ++generation.current
    setLoading(true)
    setCsrfToken('')
    try {
      const result = await getMcpConnections()
      if (current !== generation.current) return
      setConnections(result.connections)
      setCsrfToken(result.csrf_token)
      setListError(null)
    } catch {
      if (current !== generation.current) return
      setCsrfToken('')
      setConnections([])
      setListError(t('mcpConnections.error'))
    } finally {
      if (current === generation.current) setLoading(false)
    }
  }, [])

  const hasAccessResult = Boolean(ledger || access.check)
  useEffect(() => {
    if (!hasAccessResult) return
    // Only the surviving mount should request CSRF-protected session data.
    const current = generation.current
    queueMicrotask(() => { if (current === generation.current) void reload() })
    return () => { ++generation.current }
  }, [hasAccessResult, reload])
  useEffect(() => {
    const url = new URL(window.location.href)
    const requested = url.searchParams.get('mcp_profile')
    if (!requested || loading || checking) return
    const found = connections.find(item => item.id === requested)
    if (found?.status === 'active') setAccessConnection(found)
    else setError(t('mcpConnections.activeUnavailable'))
    url.searchParams.delete('mcp_profile')
    window.history.replaceState(window.history.state, '', url)
  }, [loading, checking, connections])
  useEffect(() => {
    if (manualCopyId) manualCopyInput.current?.select()
  }, [manualCopyId])

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!ready || !csrfToken || !label.trim()) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const result = await createMcpConnection(csrfToken, label)
      setConnections((current) => [
        result.connection,
        ...current.filter((connection) => connection.id !== result.connection.id),
      ])
      setNotice(t('mcpConnections.created'))
      await reload()
      setLabel('')
      setDialog(null)
      setAccessConnection(result.connection)
    } catch {
      access.refresh()
      setDialogError(t('mcpConnections.error'))
    } finally {
      setBusy(false)
    }
  }

  async function copyEndpoint(connection: McpConnectionSummary) {
    setError(null)
    setNotice(null)
    setManualCopyId(null)
    try {
      if (!await copyEndpointToClipboard(connection.endpoint)) {
        setManualCopyId(connection.id)
        setNotice(t('mcpConnections.manualCopy'))
        return
      }
      setCopiedId(connection.id)
      setNotice(t('mcpConnections.endpointCopied'))
      window.setTimeout(() => setCopiedId((current) => current === connection.id ? null : current), 1800)
    } catch {
      setManualCopyId(connection.id)
      setNotice(t('mcpConnections.manualCopy'))
    }
  }

  function openDialog(mode: 'create' | 'rename' | 'revoke' | 'delete', connection?: McpConnectionSummary) {
    const focused = document.activeElement as HTMLElement | null
    dialogTrigger.current = focused?.closest('details')?.querySelector('summary') ?? focused
    document.querySelectorAll<HTMLDetailsElement>('.mcp-management__menu[open]').forEach((menu) => { menu.open = false })
    setLabel(connection?.label || t('mcpConnections.defaultLabel'))
    setDialogError(null)
    setDialog({ mode, connection })
  }

  async function submitDialog(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!dialog || !csrfToken || busy) return
    if (dialog.mode === 'create') { await create(event); return }
    const connection = dialog.connection
    if (!connection || (dialog.mode === 'rename' && !label.trim())) return
    setBusy(true); setDialogError(null); setNotice(null)
    try {
      if (dialog.mode === 'rename') {
        const result = await renameMcpConnection(connection.id, csrfToken, label)
        setConnections((current) => current.map((item) => item.id === connection.id ? result.connection : item))
        setNotice(t('mcpConnections.renamed'))
      } else if (dialog.mode === 'revoke') {
        await revokeMcpConnection(connection.id, csrfToken)
        setNotice(t('mcpConnections.revoked'))
      } else {
        await deleteMcpConnection(connection.id, csrfToken)
        setConnections((current) => current.filter((item) => item.id !== connection.id))
        setNotice(t('mcpConnections.deleted'))
      }
      await reload()
      setDialog(null)
    } catch { setDialogError(t('mcpConnections.error')) }
    finally { setBusy(false) }
  }

  const Heading = detailed ? 'h1' : 'h2'
  const repoName = repositoryName ?? t('mcpConnections.repositoryUnavailable')

  return (
    <section className={`workspace-overview__section mcp-management${detailed ? ' mcp-management--detailed' : ''}`} id="mcp-connections" aria-labelledby="mcp-management-title">
      <div className="workspace-overview__section-heading mcp-management__heading">
        <div>
          <Heading id="mcp-management-title">{t('mcpConnections.title')}</Heading>
          {detailed && ledger?.binding
            ? <p className="mcp-management__ledger"><bdi>{repoName}</bdi> · <bdi>{ledger.binding.branch}</bdi></p>
            : <p>{t('mcpConnections.body')}</p>}
        </div>
        {detailed && <button type="button" className="mcp-management__overview-link" onClick={onBackToOverview}>{t('mcpConnections.backToOverview')}</button>}
      </div>

      {!githubReady && (
        <p className="workspace-github__notice workspace-github__notice--warning mcp-management__dependency" role="status">
          {status?.github_check?.status === 'unavailable' || !status?.github_check
            ? t('mcpConnections.githubUnverified')
            : t('mcpConnections.githubUnavailable')}
        </p>
      )}
      {githubReady && !checking && !ready && (
        <p className="workspace-github__notice workspace-github__notice--warning mcp-management__dependency" role="status">
          {t('mcpConnections.unavailable')}
        </p>
      )}
      {error && <p className="mcp-management__message mcp-management__message--error" role="alert">{error}</p>}
      {listError && <p className="mcp-management__message mcp-management__message--error" role="alert">{listError}</p>}
      {notice && <p className="mcp-management__message" role="status">{notice}</p>}

      {detailed && githubReady && ledger?.status === 'ready' && access.check?.status !== 'denied' &&
        <LedgerMemory chat={guideChat} key={JSON.stringify([ledger.binding, status?.repository?.id])} />}
      <div className="mcp-management__create">
        <div className="mcp-management__create-copy">
          <h3>{t(detailed ? 'guide.connections' : 'mcpConnections.createHeading')}</h3>
          {(!detailed || !ledger?.binding) && <p>{repoName}{ledger?.binding && <> · <bdi>{ledger.binding.branch}</bdi></>}</p>}
          {ready && <p>{canPropose(ledger.capabilities) ? t('mcpConnections.reviewed') : t('mcpConnections.readOnly')}</p>}
        </div>
        <button ref={createButton} className="workspace-button workspace-button--primary" type="button" disabled={!ready || !csrfToken || busy} onClick={() => openDialog('create')}>
          <Plus size={15} aria-hidden="true" />{t('mcpConnections.create')}
        </button>
      </div>

      {detailed && ready && ledger.capabilities.tools.includes('prepare_guide_change') &&
        <GuideHelp branch={ledger.binding?.branch} />}
      <div className="mcp-management__list-heading">
        <h3>{t('mcpConnections.existing')}</h3>
        <button className="mcp-management__refresh" type="button" onClick={() => { access.refresh(); void reload() }} disabled={loading || checking || busy}>
          <RefreshCw size={14} aria-hidden="true" />{t('mcpConnections.refresh')}
        </button>
      </div>
      {loading && connections.length === 0
        ? <p className="mcp-management__empty" role="status">{t('mcpConnections.loading')}</p>
        : connections.length === 0 && !listError
          ? <p className="mcp-management__empty">{ready ? t('mcpConnections.empty') : t('mcpConnections.noExisting')}</p>
          : connections.length > 0 && <ul className="mcp-management__list">
            {connections.map((connection) => {
              const active = connection.status === 'active'
              const labelText = connection.label || t('mcpConnections.defaultLabel')
              return <li className="mcp-management__row" key={connection.id}>
                <div className="mcp-management__row-main">
                  <div className="mcp-management__name-line">
                    <strong>{labelText}</strong>
                    <span className={`mcp-management__status mcp-management__status--${active ? 'active' : 'revoked'}`}>{active ? t('mcpConnections.active') : t('mcpConnections.revokedStatus')}</span>
                  </div>
                  <p className="mcp-management__binding">{getConnectionRepositoryName(connection, status) ?? t('mcpConnections.repositoryUnavailable')} <span aria-hidden="true">·</span> {t('mcpApproval.branch')}: <code>{connection.branch}</code></p>
                  <p className="mcp-management__endpoint"><span>{t('mcpConnections.endpoint')}</span><code title={connection.endpoint}>{connection.endpoint}</code></p>
                  {active && !checking && (!ready || !connectionMatches(ledger, connection)) && <p className="mcp-management__row-note">{t('mcpConnections.activeUnavailable')}</p>}
                </div>
                <div className="mcp-management__actions">
                  <button className="workspace-button" type="button" onClick={() => void copyEndpoint(connection)} disabled={busy}>
                    {copiedId === connection.id ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                    {copiedId === connection.id ? t('mcpConnections.copied') : t('mcpConnections.copyEndpoint')}
                  </button>
                  {active && <button className="workspace-button" type="button" onClick={() => setAccessConnection(connection)} disabled={!csrfToken || busy}>
                    <KeyRound size={14} aria-hidden="true" />{t('mcpSetup.access')}
                  </button>}
                  <details className="mcp-management__menu" onKeyDown={(event) => { if (event.key === 'Escape') { event.currentTarget.open = false; event.currentTarget.querySelector('summary')?.focus() } }} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) event.currentTarget.open = false }}>
                    <summary aria-label={`${t('mcpConnections.more')}: ${labelText}`}><MoreHorizontal size={18} aria-hidden="true" /></summary>
                    <div className="mcp-management__menu-items">
                      <button type="button" className="workspace-button" disabled={busy || !csrfToken} onClick={() => openDialog('rename', connection)}><Pencil size={14} aria-hidden="true" />{t('mcpConnections.rename')}</button>
                      {active && <button type="button" className="workspace-button mcp-management__revoke" disabled={busy || !csrfToken} onClick={() => openDialog('revoke', connection)}><Ban size={14} aria-hidden="true" />{t('mcpConnections.revoke')}</button>}
                      <button type="button" className="workspace-button mcp-management__revoke" disabled={busy || !csrfToken} onClick={() => openDialog('delete', connection)}><Trash2 size={14} aria-hidden="true" />{t('mcpConnections.delete')}</button>
                    </div>
                  </details>
                </div>
                {manualCopyId === connection.id && <div className="mcp-management__manual-copy">
                  <label>
                    <span>{t('mcpConnections.manualCopy')}</span>
                    <input ref={manualCopyInput} type="text" value={connection.endpoint} readOnly onFocus={(event) => event.currentTarget.select()} />
                  </label>
                  <p>{t('mcpConnections.manualCopyHelp')}</p>
                </div>}

              </li>
            })}
          </ul>}
      {accessConnection && <McpAccessContent capabilities={ready && connectionMatches(ledger, accessConnection) ? ledger.capabilities : undefined} connection={accessConnection} repositoryName={getConnectionRepositoryName(accessConnection, status)} csrf={csrfToken} onClose={() => { setAccessConnection(null); void reload() }} />}
      {dialog && <McpConnectionDialog mode={dialog.mode} label={label} busy={busy} error={dialogError} onLabel={setLabel} onClose={() => setDialog(null)} restoreFocus={() => { (dialogTrigger.current?.isConnected ? dialogTrigger.current : createButton.current)?.focus() }} onSubmit={(event) => void submitDialog(event)} />}
    </section>
  )
}
