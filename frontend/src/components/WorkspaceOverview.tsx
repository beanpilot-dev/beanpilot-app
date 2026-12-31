import { isGuest } from '../runtime'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowRight, Cable, CircleAlert, CircleCheck, ExternalLink, Eye, GitCommitHorizontal, Github } from 'lucide-react'
import { ApiResponseError } from '../api/http'
import { getGitHubStatus, getWorkspaceActivity, recheckGitHubStatus, startGitHubConnect } from '../api/workspace'
import type { WorkspaceActivityEvent, WorkspaceGitHubStatus } from '../api/contracts/workspace'
import { LedgerAccessCard, type WorkspaceActions } from './LedgerAccessCard'
import { LedgerFooter, LedgerIdentity, LedgerTime, RecheckButton } from './LedgerSummary'
import { disableAccess, getAccess, type LedgerStatus } from '../api/ledger-access'
import type { LedgerAccess } from '../hooks/useMcpLedger'
import { OwnerBinding } from './OwnerSetup'
import { Dialog } from './Dialog'
import { GitHubDisconnect } from './GitHubDisconnect'
import { t } from '../i18n'

interface HostedBinding {
  status: WorkspaceGitHubStatus
  onStatusChange: (status: WorkspaceGitHubStatus) => void
}

type Props = ({ standalone: true } | (HostedBinding & { standalone?: false })) & WorkspaceActions & {
  access: LedgerAccess
  onAccessChange?: () => void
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

function lostGitHubAccess(status: string) {
  return status === 'app_removed' || status === 'repository_access_removed' || status === 'suspended'
}

export function canResetGitHubIntegration(checkStatus: string, checkState: CheckState | 'idle'): boolean {
  return checkStatus === 'unavailable' || lostGitHubAccess(checkStatus) || checkState === 'failed'
}

function activityLabel(event: WorkspaceActivityEvent): string {
  if (event.type === 'ledger_access') {
    if (event.outcome === 'installed') return t('access.installEvent')
    if (event.outcome === 'adopted') return t('access.adoptEvent')
    if (event.outcome === 'disabled') return t('access.disableEvent')
    return t('access.readEvent')
  }
  if (event.type === 'publication') return t('overview.activity.publication')
  if (event.type === 'mcp_connection') return event.outcome === 'revoked' ? t('overview.activity.mcpRevoked') : t('overview.activity.mcpConnected')
  if (event.outcome === 'recovered') return t('overview.activity.githubRecovered')
  if (event.outcome === 'app_removed') return t('overview.activity.githubAppRemoved')
  if (event.outcome === 'suspended') return t('overview.activity.githubSuspended')
  if (event.outcome === 'access_removed') return t('overview.activity.githubAccessRemoved')
  if (event.outcome === 'unavailable') return t('overview.activity.githubUnavailable')
  return t('overview.activity.githubChecked')
}

export function canInspectLedger(status: WorkspaceGitHubStatus) {
  return status.workspace.integration_status === 'ready'
    && status.repository?.reserved !== false
    && status.ledger_snapshot?.setup_status === 'completed'
    && (!status.github_check || ['healthy', 'unchecked', 'unavailable'].includes(status.github_check.status))
}

export function WorkspaceOverview(props: Props) {
  const status = props.standalone ? null : props.status
  const { access } = props
  const [ledger, setLedger] = useState<LedgerStatus | null>()
  const [recovery, setRecovery] = useState<Pick<LedgerStatus, 'access_id' | 'csrf_token'>>()
  const [disabling, setDisabling] = useState(false)
  const [disableFailed, setDisableFailed] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [disabledAccess, setDisabledAccess] = useState<string>()
  const [revision, setRevision] = useState(0)
  const [attempt, setAttempt] = useState(0)
  const connected = !isGuest() && (props.standalone || canInspectLedger(props.status))
  const outage = status?.github_check?.status === 'unavailable'
  useEffect(() => {
    if (!connected) return
    const controller = new AbortController()
    setLedger(undefined)
    setRecovery(undefined)
    setConfirming(false)
    void getAccess(controller.signal).then(result => {
      if (!controller.signal.aborted) setLedger(result)
    }).catch(error => {
      if (controller.signal.aborted) return
      setLedger(null)
      const data = error instanceof ApiResponseError ? error.data : null
      if (data?.management_enabled && data.access_id && data.csrf_token) setRecovery(data)
    })
    return () => controller.abort()
  }, [connected, status?.repository?.id, outage, attempt])

  async function disableDuringOutage() {
    if (disabling || !recovery) return
    setDisabling(true)
    setDisableFailed(false)
    try {
      await disableAccess(recovery.csrf_token, recovery.access_id)
      setConfirming(false)
      refresh()
    } catch { setDisableFailed(true) }
    finally { setDisabling(false) }
  }

  async function refreshGitHubBinding() {
    if (props.standalone) return
    const latest = await getGitHubStatus({ recheck: false })
    setLedger(undefined)
    setRecovery(undefined)
    setAttempt(value => value + 1)
    props.onStatusChange(latest)
    access.refresh()
    props.onAccessChange?.()
  }

  function refresh(next?: LedgerStatus, disabled = false) {
    if (disabled) setDisabledAccess(next?.access_id)
    if (!next) setAttempt(value => value + 1)
    else setLedger(next)
    setRevision(value => value + 1)
    access.refresh()
    props.onAccessChange?.()
    if (!props.standalone) {
      void getGitHubStatus({ recheck: false }).then(props.onStatusChange).catch(() => {})
    }
  }

  const mcpLedger = !access.checking && access.ledger?.binding && ledger?.branch === access.ledger.binding.branch &&
    (props.standalone || access.ledger.binding.source_id === status?.repository?.id) ? access.ledger : undefined
  const loading = connected && !outage && ledger === undefined
  return (
    <div className="workspace-home ledger-access">
      <main className="workspace-overview">
        {connected && ledger ?
          <LedgerAccessCard key={ledger.access_id} workspaceName={status?.workspace.name} ledger={ledger}
            mcpLedger={mcpLedger} manageUrl={status?.access_id === ledger.access_id ? status.manage_url : undefined}
            onGitHubRefresh={props.standalone ? undefined : refreshGitHubBinding}
            justDisabled={disabledAccess === ledger.access_id} onRefresh={refresh}
            canChat={props.canChat} canConfigure={props.canConfigure} onNavigate={props.onNavigate} connections={!access.disabled}/>
          : <>
            <div className="workspace-overview__heading ledger-title">
              <h1>{status?.workspace.name || t('owner.ledger')}</h1>
              {props.standalone && <RecheckButton checking={loading || access.checking} disabled={access.check?.status === 'denied' || disabling}
                onClick={() => refresh()}/>}
            </div>
            {loading ? <p role="status">{t('app.loading')}</p> : props.standalone
              ? <OwnerBinding check={access.check ?? null} checking={access.checking} />
              : <GitHubBinding onNavigate={props.onNavigate} status={props.status} onStatusChange={props.onStatusChange}
                  onGitHubRefresh={refreshGitHubBinding} onRetry={connected ? () => setAttempt(value => value + 1) : undefined} />}
            {connected && recovery && <>
              <button type="button" className="link" onClick={() => { setDisableFailed(false); setConfirming(true) }}>{t('access.disable')}</button>
              {confirming && <Dialog labelledBy="disable-offline" busy={disabling} onClose={() => setConfirming(false)}>
                <h2 id="disable-offline">{t('access.disableTitle')}</h2>
                {status?.repository && <p><code>{status.repository.full_name}</code></p>}
                <p>{t('access.disableEffect')}</p><p>{t('access.disableKeep')}</p>
                {disableFailed && <p role="alert">{t('access.unavailable')}</p>}
                <div className="ui-dialog__actions">
                  <button autoFocus className="link quiet" disabled={disabling} onClick={() => setConfirming(false)}>{t('conversation.cancel')}</button>
                  <button className="workspace-button workspace-button--danger" disabled={disabling} onClick={() => void disableDuringOutage()}>{t('access.disableConfirm')}</button>
                </div>
              </Dialog>}
            </>}
          </>}
        {!isGuest() && <WorkspaceActivity key={status?.workspace.id} revision={revision} />}
      </main>
    </div>
  )
}

function GitHubBinding({ status, onStatusChange, onNavigate, onGitHubRefresh, onRetry }: HostedBinding & Pick<WorkspaceActions, 'onNavigate'> & {
  onGitHubRefresh: () => Promise<void>
  onRetry?: () => void
}) {
  const [checkState, setCheckState] = useState<CheckState | 'idle'>('idle')
  const [connecting, setConnecting] = useState(false)
  const [recheckFailure, setRecheckFailure] = useState<RecheckFailure | null>(null)
  const [reconnectFailed, setReconnectFailed] = useState(false)
  const statusChange = useRef(onStatusChange)
  statusChange.current = onStatusChange
  const checkGeneration = useRef(0)
  const checkInFlight = useRef(false)
  const csrfToken = status.csrf_token

  const integration = status.workspace.integration_status
  const disconnected = integration === 'not_connected' || status.repository?.reserved === false
  // Closing GitHub leaves an installation in progress. The saved ledger may
  // still route here, so all retryable onboarding states need both entry points.
  const canConnect = integration !== 'ready' && integration !== 'setting_up'
  const canRecheck = !disconnected && ['ready', 'setting_up', 'revoked', 'suspended'].includes(integration)
  const recheck = useCallback(async (retry?: () => void) => {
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
      if (canInspectLedger(result)) retry?.()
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
    if (canRecheck && status.repository?.id && csrfToken) {
      // StrictMode replays mount effects; only the surviving entry starts a check.
      void Promise.resolve().then(() => { if (active) void recheck() })
    }
    return () => {
      active = false
      // Ignore responses after navigation, a binding change, or reset.
      ++checkGeneration.current
      checkInFlight.current = false
    }
  }, [status.workspace.id, status.repository?.id, csrfToken, recheck, canRecheck])

  const ledger = status.ledger_snapshot
  const setupReady = ledger?.setup_status === 'completed'
  const checkStatus = disconnected ? 'unchecked' : status.github_check?.status ?? 'unchecked'
  const needsReconnect = status.github_check?.reason_code === 'github_reconnect_required'
  const isHealthy = checkStatus === 'healthy' && integration === 'ready' && setupReady
  const needsSetup = !setupReady && !disconnected && checkStatus === 'healthy'
  const canManage = !needsReconnect && ['repository_access_removed', 'suspended', 'unavailable'].includes(checkStatus)

  function healthLabel() {
    if (disconnected || checkStatus === 'app_removed') return t('overview.github.disconnected')
    if (checkStatus === 'unchecked' && checkState === 'checking') return t('overview.github.checking')
    if (isHealthy) return t('overview.github.healthy')
    if (checkStatus === 'repository_access_removed') return t('overview.github.accessRemoved')
    if (checkStatus === 'suspended') return t('overview.github.suspended')
    if (checkStatus === 'unavailable') return t('overview.github.unavailable')
    return setupReady ? t('overview.github.unchecked') : t('overview.github.setupNeeded')
  }

  function recoveryMessage() {
    if (checkState === 'failed') {
      if (recheckFailure === 'origin') return t('overview.github.recheckOriginError')
      if (recheckFailure === 'csrf') return t('overview.github.recheckCsrfError')
      if (recheckFailure === 'rateLimit') return t('overview.github.recheckRateLimitError')
      return t('overview.github.recheckRequestError')
    }
    if (needsReconnect) return t('access.reconnectRequired')
    if (checkStatus === 'app_removed') return t('overview.activity.githubAppRemoved')
    if (checkStatus === 'repository_access_removed') return t('overview.github.accessRemovedBody')
    if (checkStatus === 'suspended') return t('overview.github.suspendedBody')
    if (checkStatus === 'unavailable') return t('overview.github.unavailableBody')
    return onRetry ? t('access.refreshFailure') : null
  }

  async function reconnect(mode: 'install' | 'reconnect') {
    setConnecting(true)
    setReconnectFailed(false)
    try {
      await startGitHubConnect(mode)
    } catch {
      setConnecting(false)
      setReconnectFailed(true)
    }
  }

  const validationLabel = ledger?.validation_status
    ? ledger.validation_status === 'passed' || ledger.validation_status === 'valid'
      ? t('overview.github.validationPassed')
      : ledger.validation_status === 'failed' || ledger.validation_status === 'invalid'
        ? t('overview.github.validationFailed')
        : ledger.validation_status
    : null
  const validatedAt = ledger?.validated_at ? new Date(ledger.validated_at) : null
  const validationDate = validatedAt && !Number.isNaN(validatedAt.getTime())
    ? validatedAt.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : null
  const problem = recoveryMessage()
  const lastChecked = disconnected ? null : status.github_check?.checked_at
  const CheckIcon = isHealthy ? CircleCheck : CircleAlert

  return (
    <article className={`workspace-github ledger-card ledger-recovery workspace-github--${checkStatus}`}
      aria-label={t('overview.github.title')}>
      <LedgerIdentity hosted name={status.repository?.full_name ?? t('overview.github.repositoryUnavailable')}
        branch={status.repository?.default_branch} entry={ledger?.entry_path}>
        <div className="ledger-result">
          <span className={`ledger-status ${isHealthy ? 'is-valid' : 'is-error'}`} role="status">
            <CheckIcon size={15} aria-hidden="true" />{healthLabel()}
          </span>
          {canRecheck && <RecheckButton label={t('overview.github.recheck')} checking={checkState === 'checking'}
            disabled={connecting || !csrfToken} onClick={() => void recheck(onRetry)}/>}
        </div>
      </LedgerIdentity>
      <div className="ledger-recovery__body">
        {problem && <p role="alert">{problem}</p>}
        {needsSetup && <p className="workspace-github__notice workspace-github__notice--warning">{t('overview.github.setupNeededBody')}</p>}
        {reconnectFailed && <p className="workspace-github__notice workspace-github__notice--warning" role="alert">{t('overview.github.reconnectError')}</p>}

        <div className="workspace-github__actions">
          {(canConnect || lostGitHubAccess(checkStatus) || needsReconnect) && <>
            <button className="workspace-button workspace-button--primary" type="button" onClick={() => void reconnect('reconnect')} disabled={connecting}>
              <Github size={16} aria-hidden="true"/>
              {connecting ? t('overview.github.reconnecting') : t('access.reconnect')}
            </button>
            <button className="workspace-button" type="button" onClick={() => void reconnect('install')} disabled={connecting}>
              <ExternalLink size={16} aria-hidden="true"/>{t('setup.installGithubApp')}
            </button>
          </>}
          {needsSetup && <button className="workspace-button workspace-button--primary"
            type="button" onClick={() => onNavigate('/onboarding')}>{t('overview.github.finishSetup')}<ArrowRight size={14} aria-hidden="true" /></button>}
          {canManage && status.manage_url && (
            <a className="link" href={status.manage_url} target="_blank" rel="noreferrer">
              {checkStatus === 'repository_access_removed' ? t('overview.github.manageAccess') : t('overview.github.manageInstallation')}
              <ExternalLink size={14} aria-hidden="true" />
            </a>
          )}
          {!disconnected && status.repository && (canConnect || canResetGitHubIntegration(checkStatus, checkState)) &&
            <GitHubDisconnect accessId={status.access_id} csrfToken={csrfToken} repository={status.repository?.full_name}
              disabled={connecting || checkState === 'checking'} onRefresh={onGitHubRefresh} />}
        </div>
      </div>
      {ledger && <details className="ledger-recovery__snapshot">
        <summary>{t('overview.github.savedSnapshot')}</summary>
        <dl className="workspace-github__details">
          {ledger.sidecar_write_dir && <div><dt>{t('overview.github.writeArea')}</dt><dd>{ledger.sidecar_write_dir}</dd></div>}
          <div><dt>{t('overview.github.lastValidation')}</dt><dd>{validationLabel ?? t('overview.github.notValidated')}</dd></div>
          {ledger.validated_revision && <div><dt>{t('overview.github.validatedRevision')}</dt><dd>{ledger.validated_revision}</dd></div>}
        </dl>
        {validationDate && <p className="workspace-github__snapshot-note">{t('overview.github.validatedAt', { date: validationDate })}</p>}
      </details>}
      <LedgerFooter revision={ledger?.validated_revision} checkedAt={lastChecked}/>
    </article>
  )
}

function WorkspaceActivity({ revision }: { revision: number }) {
  const [activity, setActivity] = useState<WorkspaceActivityEvent[] | null>(null)
  const [activityFailed, setActivityFailed] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    void getWorkspaceActivity(controller.signal).then(events => {
      if (controller.signal.aborted) return
      setActivity(events.filter(event => event.type !== 'github_check' || event.outcome !== 'healthy'))
      setActivityFailed(false)
    }).catch(() => {
      if (!controller.signal.aborted) setActivityFailed(true)
    })
    return () => controller.abort()
  }, [revision])

  return (
    <section className="activity-section" aria-labelledby="overview-activity-title">
      <h2 id="overview-activity-title">{t('overview.activity.title')}</h2>
      {activity === null && !activityFailed && <p className="workspace-activity__state" role="status">{t('overview.activity.loading')}</p>}
      {activityFailed && <p className="workspace-activity__state" role="alert">{t('overview.activity.error')}</p>}
      {activity && activity.length === 0 && <p className="workspace-activity__state">{t('overview.activity.empty')}</p>}
      {activity && activity.length > 0 && <ActivityList events={activity} />}
    </section>
  )
}

export function ActivityList({ events }: { events: WorkspaceActivityEvent[] }) {
  return <ol className="workspace-activity">
    {events.map(event => {
      const Icon = event.outcome === 'disabled' ? Eye : event.type === 'publication' ? GitCommitHorizontal
        : event.type === 'mcp_connection' ? Cable
        : event.type === 'github_check' && event.outcome !== 'recovered' ? CircleAlert : CircleCheck
      return <li className="workspace-activity__item" key={event.id}>
        <div><Icon size={16} aria-hidden="true"/>{activityLabel(event)}
          {event.revision && <code>{event.revision.slice(0, 7)}</code>}
        </div>
        <LedgerTime value={event.occurred_at}/>
      </li>
    })}
  </ol>
}
