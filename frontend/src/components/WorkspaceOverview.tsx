import { LedgerMemory, type GuideChat } from './LedgerMemory'
import { isGuest } from '../runtime'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowRight, Check, ExternalLink, Github, RotateCw } from 'lucide-react'
import { ApiResponseError } from '../api/http'
import { getGitHubStatus, getWorkspaceActivity, recheckGitHubStatus, resetGitHubIntegration, startGitHubConnect } from '../api/workspace'
import type { WorkspaceActivityEvent, WorkspaceGitHubStatus } from '../api/contracts/workspace'
import { McpConnectionsPanel } from './McpConnectionsPanel'
import type { LedgerAccess } from '../hooks/useMcpLedger'
import { OwnerBinding } from './OwnerSetup'
import { Dialog } from './Dialog'
import { t } from '../i18n'

interface HostedBinding {
  status: WorkspaceGitHubStatus
  onStatusChange: (status: WorkspaceGitHubStatus) => void
}

type Props = ({ standalone: true } | (HostedBinding & { standalone?: false })) & {
  guideChat?: GuideChat
  access: LedgerAccess
}

type CheckState = 'checking' | 'complete' | 'failed'
type RecheckFailure = 'origin' | 'csrf' | 'rateLimit' | 'generic'

export function getRecheckFailure(error: unknown): RecheckFailure {
  if (!(error instanceof ApiResponseError)) return 'generic'
  const code = error.data && typeof error.data === 'object' && 'code' in error.data
    ? String(error.data.code)
    : ''
  if (code === 'csrf_origin_invalid') return 'origin'
  if (code === 'csrf_token_invalid') return 'csrf'
  if (error.status === 429) return 'rateLimit'
  return 'generic'
}

export function canResetGitHubIntegration(checkStatus: string, checkState: CheckState | 'idle'): boolean {
  return checkStatus === 'unavailable' || checkStatus === 'app_removed' || checkState === 'failed'
}

function activityLabel(event: WorkspaceActivityEvent): string {
  if (event.type === 'publication') return t('overview.activity.publication')
  if (event.type === 'mcp_connection') return event.outcome === 'revoked' ? t('overview.activity.mcpRevoked') : t('overview.activity.mcpConnected')
  if (event.outcome === 'recovered') return t('overview.activity.githubRecovered')
  if (event.outcome === 'app_removed') return t('overview.activity.githubAppRemoved')
  if (event.outcome === 'suspended') return t('overview.activity.githubSuspended')
  if (event.outcome === 'access_removed') return t('overview.activity.githubAccessRemoved')
  if (event.outcome === 'unavailable') return t('overview.activity.githubUnavailable')
  return t('overview.activity.githubChecked')
}

export function WorkspaceOverview(props: Props) {
  const status = props.standalone ? null : props.status
  const { access } = props
  return (
    <div className="workspace-home">
      <main className="workspace-overview">
        <div className="workspace-overview__heading">
          <p className="workspace-overview__eyebrow">{status?.workspace.name ?? t('owner.workspace')}</p>
          <h1>{t('overview.title')}</h1>
          <p>{t('overview.description')}</p>
        </div>

        {props.standalone
          ? <OwnerBinding check={access.check ?? null} checking={access.checking} onRecheck={access.refresh} />
          : <GitHubBinding status={props.status} onStatusChange={props.onStatusChange} />}

        {access.disabled && !isGuest() && access.check?.status !== 'denied' &&
          (props.standalone ? access.check?.status === 'ready' : status?.workspace.integration_status === 'ready') &&
          <LedgerMemory chat={props.guideChat} key={status?.repository?.id ?? (access.check?.status === 'ready' ? access.check.branch : null)} />}
        {!access.disabled && <McpConnectionsPanel standalone={props.standalone} access={access} status={status} />}
        {!props.standalone && <WorkspaceActivity />}
      </main>
    </div>
  )
}

function GitHubBinding({ status, onStatusChange }: HostedBinding) {
  const [checkState, setCheckState] = useState<CheckState | 'idle'>('idle')
  const [connecting, setConnecting] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [resetDialogOpen, setResetDialogOpen] = useState(false)
  const [resetFailed, setResetFailed] = useState(false)
  const [resetSucceeded, setResetSucceeded] = useState(false)
  const [recheckFailure, setRecheckFailure] = useState<RecheckFailure | null>(null)
  const [reconnectFailed, setReconnectFailed] = useState(false)
  const statusChange = useRef(onStatusChange)
  statusChange.current = onStatusChange
  const checkGeneration = useRef(0)
  const checkInFlight = useRef(false)
  const csrfToken = status.csrf_token

  const recheck = useCallback(async () => {
    if (checkInFlight.current) return
    if (!csrfToken) {
      setCheckState('failed')
      setRecheckFailure('csrf')
      return
    }
    const generation = ++checkGeneration.current
    checkInFlight.current = true
    setCheckState('checking')
    setRecheckFailure(null)
    try {
      const result = await recheckGitHubStatus(csrfToken)
      if (generation !== checkGeneration.current) return
      statusChange.current(result)
      setCheckState('complete')
    } catch (error) {
      if (generation !== checkGeneration.current) return
      setCheckState('failed')
      setRecheckFailure(getRecheckFailure(error))
    } finally {
      if (generation === checkGeneration.current) checkInFlight.current = false
    }
  }, [csrfToken])

  useEffect(() => {
    let active = true
    setCheckState('idle')
    setRecheckFailure(null)
    if (status.repository?.id && csrfToken) {
      // StrictMode replays mount effects; only the surviving entry starts a check.
      void Promise.resolve().then(() => { if (active) void recheck() })
    }
    return () => {
      active = false
      // Ignore responses after navigation, a binding change, or reset.
      ++checkGeneration.current
      checkInFlight.current = false
    }
  }, [status.workspace.id, status.repository?.id, csrfToken, recheck])

  const ledger = status.ledger_snapshot
  const setupReady = ledger?.setup_status === 'completed'
  const checkStatus = status.workspace.integration_status === 'not_connected'
      ? 'unchecked'
      : status.github_check?.status ?? 'unchecked'
  const disconnected = status.workspace.integration_status === 'not_connected'
  const healthLabel = disconnected
    ? t('overview.github.disconnected')
    : checkStatus === 'unchecked' && checkState === 'checking'
    ? t('overview.github.checking')
    : checkStatus === 'healthy' && status.workspace.integration_status === 'ready' && setupReady
      ? t('overview.github.healthy')
      : checkStatus === 'app_removed'
        ? t('overview.github.appRemoved')
        : checkStatus === 'repository_access_removed'
          ? t('overview.github.accessRemoved')
          : checkStatus === 'suspended'
            ? t('overview.github.suspended')
            : checkStatus === 'unavailable'
              ? t('overview.github.unavailable')
              : !setupReady
                ? t('overview.github.setupNeeded')
                : t('overview.github.unchecked')
  const isHealthy = checkStatus === 'healthy' && status.workspace.integration_status === 'ready' && setupReady
  const hasManageUrl = Boolean(status.manage_url)

  async function reconnect(mode: "install" | "reconnect" = checkStatus === 'app_removed' ? 'install' : 'reconnect') {
    setConnecting(true)
    setReconnectFailed(false)
    try {
      await startGitHubConnect(mode)
    } catch {
      setConnecting(false)
      setReconnectFailed(true)
    }
  }

  async function resetIntegration() {
    if (!status.csrf_token || resetting) return
    ++checkGeneration.current
    checkInFlight.current = false
    setCheckState('idle')
    setResetting(true)
    setResetFailed(false)
    setResetSucceeded(false)
    setRecheckFailure(null)
    try {
      await resetGitHubIntegration(status.csrf_token)
      const refreshed = await getGitHubStatus()
      onStatusChange(refreshed)
      setCheckState('idle')
      setResetSucceeded(true)
      setResetDialogOpen(false)
    } catch {
      setResetFailed(true)
    } finally {
      setResetting(false)
    }
  }

  const validationLabel = ledger?.validation_status
    ? ledger.validation_status === 'passed' || ledger.validation_status === 'valid'
      ? t('overview.github.validationPassed')
      : ledger.validation_status === 'failed' || ledger.validation_status === 'invalid'
        ? t('overview.github.validationFailed')
        : ledger.validation_status
    : null
  const validationDate = ledger?.validated_at
    ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ledger.validated_at))
    : null
  const lastChecked = status.github_check?.checked_at
    ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(status.github_check.checked_at))
    : null

  return (
    <>
      <section className="workspace-overview__section" aria-labelledby="overview-github-title">
        <div className="workspace-overview__section-heading">
          <div>
            <h2 id="overview-github-title">{t('overview.github.title')}</h2>
            <p>{t('overview.github.description')}</p>
          </div>
        </div>
        <article className={`workspace-github workspace-github--${isHealthy ? 'healthy' : checkStatus}`}>
          <div className="workspace-github__header">
            <div className="workspace-github__identity">
              <span className="workspace-github__icon"><Github size={22} aria-hidden="true" /></span>
              <div>
                <h3>{status.repository?.full_name ?? t('overview.github.repositoryUnavailable')}</h3>
                <p>{isHealthy ? t('overview.github.connectedDescription') : t('overview.github.disconnectedDescription')}</p>
              </div>
            </div>
            <span className={`workspace-github__status workspace-github__status--${isHealthy ? 'healthy' : checkStatus}`} role="status">
              {checkState === 'complete' && isHealthy && <Check size={14} aria-hidden="true" />}
              {healthLabel}
            </span>
          </div>

          {(checkState === 'failed' || checkStatus === 'app_removed' || checkStatus === 'repository_access_removed' || checkStatus === 'suspended' || checkStatus === 'unavailable') && (
            <p className={`workspace-github__notice ${checkStatus === 'unavailable' || checkState === 'failed' ? 'workspace-github__notice--warning' : ''}`} role="alert">
              {checkState === 'failed' && recheckFailure
                ? recheckFailure === 'origin'
                  ? t('overview.github.recheckOriginError')
                  : recheckFailure === 'csrf'
                    ? t('overview.github.recheckCsrfError')
                    : recheckFailure === 'rateLimit'
                      ? t('overview.github.recheckRateLimitError')
                      : t('overview.github.recheckRequestError')
                : checkStatus === 'app_removed'
                ? t('overview.github.appRemovedBody')
                : checkStatus === 'repository_access_removed'
                  ? t('overview.github.accessRemovedBody')
                  : checkStatus === 'suspended'
                    ? t('overview.github.suspendedBody')
                    : t('overview.github.unavailableBody')}
            </p>
          )}

          {!setupReady && (
            <p className="workspace-github__notice workspace-github__notice--warning">{t('overview.github.setupNeededBody')}</p>
          )}
          {reconnectFailed && <p className="workspace-github__notice workspace-github__notice--warning" role="alert">{t('overview.github.reconnectError')}</p>}
          {resetFailed && <p className="workspace-github__notice workspace-github__notice--warning" role="alert">{t('overview.github.resetError')}</p>}
          {resetSucceeded && <p className="workspace-github__notice" role="status">{t('overview.github.resetSucceeded')}</p>}

          <dl className="workspace-github__details">
            <div><dt>{t('overview.github.repository')}</dt><dd>{status.repository?.full_name ?? t('overview.github.notAvailable')}</dd></div>
            <div><dt>{t('overview.github.branch')}</dt><dd>{status.repository?.default_branch ?? t('overview.github.notAvailable')}</dd></div>
            <div><dt>{t('overview.github.ledgerEntry')}</dt><dd>{ledger?.entry_path ?? t('overview.github.notAvailable')}</dd></div>
            <div><dt>{t('overview.github.writeArea')}</dt><dd>{ledger?.sidecar_write_dir ?? t('overview.github.notAvailable')}</dd></div>
            <div><dt>{t('overview.github.lastValidation')}</dt><dd>{validationLabel ?? t('overview.github.notValidated')}</dd></div>
            <div><dt>{t('overview.github.validatedRevision')}</dt><dd>{ledger?.validated_revision ?? t('overview.github.notAvailable')}</dd></div>
          </dl>
          {validationDate && <p className="workspace-github__snapshot-note">{t('overview.github.validatedAt', { date: validationDate })}</p>}
          {lastChecked && <p className="workspace-github__checked-at">{t('overview.github.checkedAt', { date: lastChecked })}</p>}

          <div className="workspace-github__actions">
            {!disconnected && <button className="workspace-button workspace-button--primary" type="button" onClick={() => void recheck()} disabled={checkState === 'checking' || !status.csrf_token || resetting}>
              <RotateCw size={15} aria-hidden="true" />
              {checkState === 'checking' ? t('overview.github.rechecking') : t('overview.github.recheck')}
            </button>}
            {disconnected && <button className="workspace-button workspace-button--primary" type="button" onClick={() => void reconnect()} disabled={connecting}>
              {connecting ? t('overview.github.reconnecting') : t('overview.github.connect')}
            </button>}
            {disconnected && <button className="workspace-button" type="button" onClick={() => void reconnect('install')} disabled={connecting}>
              {t('setup.installGithubApp')}
            </button>}
            {checkStatus === 'app_removed' && (
              <button className="workspace-button" type="button" onClick={() => void reconnect()} disabled={connecting}>
                {connecting ? t('overview.github.reconnecting') : t('overview.github.reconnect')}
              </button>
            )}
            {(checkStatus === 'repository_access_removed' || checkStatus === 'suspended') && hasManageUrl && (
              <a className="workspace-button" href={status.manage_url!} target="_blank" rel="noreferrer">
                {checkStatus === 'suspended' ? t('overview.github.manageInstallation') : t('overview.github.manageAccess')}
                <ExternalLink size={14} aria-hidden="true" />
              </a>
            )}
            {checkStatus === 'unavailable' && hasManageUrl && (
              <a className="workspace-button" href={status.manage_url!} target="_blank" rel="noreferrer">{t('overview.github.manageInstallation')}<ExternalLink size={14} aria-hidden="true" /></a>
            )}
            {canResetGitHubIntegration(checkStatus, checkState) && <button className="workspace-button" type="button" onClick={() => { setResetFailed(false); setResetDialogOpen(true) }} disabled={resetting || !status.csrf_token}>
              {resetting ? t('overview.github.resetting') : t('overview.github.reset')}
            </button>}
            {!setupReady && <a className="workspace-button" href="/onboarding">{t('overview.github.finishSetup')}<ArrowRight size={14} aria-hidden="true" /></a>}
          </div>
        </article>
      </section>
      {resetDialogOpen && <Dialog labelledBy="github-reset-title" busy={resetting} onClose={() => setResetDialogOpen(false)}>
        <h2 id="github-reset-title">{t('overview.github.reset')}</h2>
        <p>{t('overview.github.confirmReset')}</p>
        {resetFailed && <p className="mcp-review__error" role="alert">{t('overview.github.resetError')}</p>}
        <div className="ui-dialog__actions">
          <button autoFocus className="workspace-button" type="button" disabled={resetting} onClick={() => setResetDialogOpen(false)}>{t('conversation.cancel')}</button>
          <button className="workspace-button workspace-button--danger" type="button" disabled={resetting || !status.csrf_token} onClick={() => void resetIntegration()}>
            {resetting ? t('overview.github.resetting') : t('overview.github.reset')}
          </button>
        </div>
      </Dialog>}
    </>
  )
}

function WorkspaceActivity() {
  const [activity, setActivity] = useState<WorkspaceActivityEvent[] | null>(null)
  const [activityFailed, setActivityFailed] = useState(false)

  useEffect(() => {
    void getWorkspaceActivity().then((events) => {
      setActivity(events)
      setActivityFailed(false)
    }).catch(() => {
      setActivityFailed(true)
      setActivity(null)
    })
  }, [])

  return (
    <section className="workspace-overview__section" aria-labelledby="overview-activity-title">
      <div className="workspace-overview__section-heading">
        <div>
          <h2 id="overview-activity-title">{t('overview.activity.title')}</h2>
          <p>{t('overview.activity.description')}</p>
        </div>
      </div>
      {activity === null && !activityFailed && <p className="workspace-activity__state" role="status">{t('overview.activity.loading')}</p>}
      {activityFailed && <p className="workspace-activity__state" role="alert">{t('overview.activity.error')}</p>}
      {activity && activity.length === 0 && <p className="workspace-activity__state">{t('overview.activity.empty')}</p>}
      {activity && activity.length > 0 && (
        <ol className="workspace-activity">
          {activity.map((event) => (
            <li className="workspace-activity__item" key={event.id}>
              <div className="workspace-activity__copy">
                <strong>{activityLabel(event)}</strong>
                {event.reference_id && <span>{t('overview.activity.reference', { id: event.reference_id })}</span>}
                {event.request_id && <span>{t('overview.activity.request', { id: event.request_id })}</span>}
                {event.revision && <span>{t('overview.activity.revision', { revision: event.revision.slice(0, 12) })}</span>}
              </div>
              <time dateTime={event.occurred_at}>{new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(event.occurred_at))}</time>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}
