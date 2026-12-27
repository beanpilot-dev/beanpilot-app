import {
  HelpCircle,
  Loader2,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { cancelOnboardingSetup, confirmEntryFile, confirmOnboardingSetup, discoverWorkspaceRepository, getOnboardingStatus, previewOnboardingSetup } from '../api/onboarding'
import { getGitHubStatus, startGitHubConnect } from '../api/workspace'
import type { GitHubIntegrationStatus } from '../api/contracts/workspace'
import type { OnboardingConfirmResult, OnboardingDiscoveryResult, OnboardingPreviewResult, OnboardingStatus, SetupAttempt } from '../api/contracts/onboarding'
import { ApiResponseError } from '../api/http'
import {
  ActivityPanel,
  currentStep,
  githubOnboardingFailureText,
  Notice,
  Stepper,
  useCallbackNotice,
} from './onboarding/SetupPrimitives'
import { DialogKind, SetupDialogs } from './onboarding/SetupDialogs'
import { ManualEntryScreen, MultipleCandidatesScreen, OneCandidateScreen } from './onboarding/EntryFileScreens'
import { LedgerCheckFailedScreen, LedgerCheckPassedScreen, RunningLedgerCheckScreen } from './onboarding/LedgerCheckScreens'
import { SidecarMissingScreen, SidecarPreviewScreen, SidecarReadyScreen } from './onboarding/SidecarScreens'
import {
  CancelledSetupScreen,
  CleanRepositoryScreen,
  ConnectRepositoryScreen,
  ConnectionPendingScreen,
  InitializePreviewScreen,
  MultipleRepositoryRecoveryScreen,
  RepositoryChangedScreen,
  RepositoryUnavailableScreen,
  ScanningRepositoryScreen,
  SetupFailedScreen,
  WelcomeSetupScreen,
  WorkspaceReadyScreen,
} from './onboarding/SetupScreens'
import { t } from '../i18n'
import { getLandingUrl, useAppOrigins } from '../lib/host'
import { Brand } from './Brand'

interface Props {
  onReady: (conversationId?: string | null) => void
  onSignOut: () => void
}

type LedgerCheckState = 'idle' | 'running' | 'passed' | 'failed'
const DEFAULT_LEDGER_TITLE = 'Personal Ledger'
const DEFAULT_OPERATING_CURRENCY = 'USD'
const CALLBACK_QUERY_PARAMS = [
  'onboarding_status',
  'onboarding_reason',
  'github_status',
  'github_reason',
  'request_id',
]

export function Onboarding({ onReady, onSignOut }: Props) {
  const origins = useAppOrigins()
  const guide = getLandingUrl(window.location.origin, '/guide', origins)
  const [callbackParams] = useState(() => new URLSearchParams(window.location.search))
  const [gitStatus, setGitStatus] = useState<GitHubIntegrationStatus | null>(null)
  const [gitStatusReason, setGitStatusReason] = useState<string | null>(null)
  const [setupStatus, setSetupStatus] = useState<OnboardingStatus | null>(null)
  const [discovery, setDiscovery] = useState<OnboardingDiscoveryResult | null>(null)
  const [preview, setPreview] = useState<OnboardingPreviewResult | null>(null)
  const [confirmResult, setConfirmResult] = useState<OnboardingConfirmResult | null>(null)
  const [selectedEntryPath, setSelectedEntryPath] = useState('')
  const [manualEntryPath, setManualEntryPath] = useState('')
  const [ledgerTitle, setLedgerTitle] = useState(DEFAULT_LEDGER_TITLE)
  const [operatingCurrency, setOperatingCurrency] = useState(defaultOperatingCurrency)
  const [entryConfirmed, setEntryConfirmed] = useState(false)
  const [showWelcome, setShowWelcome] = useState(true)
  const [lastEntryDiscoveryStatus, setLastEntryDiscoveryStatus] = useState<string | null>(null)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [ledgerCheckState, setLedgerCheckState] = useState<LedgerCheckState>('idle')
  const [ledgerCheckAcknowledged, setLedgerCheckAcknowledged] = useState(false)
  const [showSidecarReady, setShowSidecarReady] = useState(false)
  const [cancelled, setCancelled] = useState(false)
  const [dialog, setDialog] = useState<DialogKind>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setMessage(null)
    setCancelled(false)
    try {
      const github = await getGitHubStatus()
      setGitStatus(github.workspace.integration_status)
      setGitStatusReason(github.workspace.integration_status_reason)
      if (github.workspace.integration_status !== 'not_connected') {
        setShowWelcome(false)
      }
      if (github.workspace.integration_status === 'ready') {
        setSetupStatus(null)
        return
      }
      if (github.workspace.integration_status === 'setting_up') {
        const status = await getOnboardingStatus()
        setSetupStatus(status)
        hydrateFromAttempt(status.setup_attempt)
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : t('error.setupUnavailable'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    const url = new URL(window.location.href)
    let changed = false
    for (const param of CALLBACK_QUERY_PARAMS) {
      if (url.searchParams.has(param)) {
        url.searchParams.delete(param)
        changed = true
      }
    }
    if (changed) {
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
    }
  }, [])

  const activeStep = currentStep(gitStatus, discovery, preview, confirmResult, setupStatus?.setup_attempt)
  const candidates = discovery?.candidates ?? []
  const selectedCandidate = candidates.find((candidate) => candidate.path === selectedEntryPath) ?? candidates[0]
  const sidecar = discovery?.sidecar ?? null
  const expectedHead = preview?.head_sha ?? discovery?.head_sha ?? setupStatus?.setup_attempt?.expected_head_sha ?? null
  const workspaceReady = gitStatus === 'ready' || confirmResult?.status === 'success'
  const repositoryName = setupStatus?.repository?.full_name ?? t('setup.connectedRepositoryFallback')
  const callbackNotice = useCallbackNotice(callbackParams)
  const callbackReason = useMemo(() => {
    return callbackParams.get('onboarding_reason') ?? callbackParams.get('github_reason')
  }, [callbackParams])
  const multipleRepositoryRecovery = callbackReason === 'select_exactly_one_repository' || gitStatusReason === 'select_exactly_one_repository'

  useEffect(() => {
    if (!loading && gitStatus === 'setting_up' && !discovery && !preview && !busy && !multipleRepositoryRecovery) {
      void scanRepository()
    }
  }, [busy, discovery, gitStatus, loading, multipleRepositoryRecovery, preview])

  async function scanRepository() {
    setBusy('scan')
    setMessage(null)
    setConfirmResult(null)
    setPreview(null)
    setEntryConfirmed(false)
    setGitStatusReason(null)
    setLedgerCheckState('idle')
    setLedgerCheckAcknowledged(false)
    setShowSidecarReady(false)
    setCancelled(false)
    try {
      const result = await discoverWorkspaceRepository()
      setDiscovery(result)
      hydrateFromDiscovery(result)
      await refreshSetupStatus()
    } catch (error) {
      const data = onboardingErrorData<OnboardingDiscoveryResult>(error)
      if (data) {
        setDiscovery(data)
      }
      setMessage(error instanceof Error ? error.message : t('error.rescanFailed'))
    } finally {
      setBusy(null)
    }
  }

  async function refreshSetupStatus() {
    try {
      const status = await getOnboardingStatus()
      setSetupStatus(status)
      if (status.workspace.integration_status === 'ready') {
        setGitStatus('ready')
      }
    } catch {
      // The GitHub status endpoint remains the source for non-setup states.
    }
  }

  async function submitEntry(path: string) {
    if (!path.trim()) return
    setBusy('entry')
    setMessage(null)
    setConfirmResult(null)
    setLedgerCheckState('running')
    setLedgerCheckAcknowledged(false)
    setShowSidecarReady(false)
    try {
      const result = await confirmEntryFile(path.trim(), expectedHead)
      setDiscovery(result)
      hydrateFromDiscovery(result)
      setEntryConfirmed(true)
      setLedgerCheckState('passed')
      await refreshSetupStatus()
      if (result.sidecar?.status === 'configured') {
        setShowSidecarReady(true)
      }
    } catch (error) {
      const data = onboardingErrorData<OnboardingDiscoveryResult>(error)
      if (data) {
        setDiscovery(data)
        hydrateFromDiscovery(data)
      } else {
        setDiscovery((previous) => previous ? { ...previous, discovery_status: 'invalid_request' } : previous)
      }
      setLedgerCheckState('failed')
      setMessage(error instanceof Error ? error.message : t('error.entryCheckFailed'))
    } finally {
      setBusy(null)
    }
  }

  async function requestPreview(operation: 'initialize_ledger' | 'install_sidecar') {
    setBusy(operation)
    setMessage(null)
    try {
      const result = await previewOnboardingSetup({
        operation,
        entry_path: operation === 'install_sidecar' ? (selectedEntryPath || discovery?.selected_entry_path || null) : null,
        sidecar_main_path: sidecar?.sidecar_main_path ?? setupStatus?.setup_attempt?.sidecar_main_path ?? null,
        sidecar_write_dir: sidecar?.sidecar_write_dir ?? setupStatus?.setup_attempt?.sidecar_write_dir ?? null,
        ledger_title: operation === 'initialize_ledger' ? normalizeLedgerTitle(ledgerTitle) : null,
        operating_currency: operation === 'initialize_ledger' ? normalizeOperatingCurrency(operatingCurrency) : null,
        expected_head_sha: expectedHead,
      })
      setPreview(result)
      await refreshSetupStatus()
    } catch (error) {
      const data = onboardingErrorData<OnboardingPreviewResult>(error)
      if (data) {
        setPreview(data)
      }
      setMessage(error instanceof Error ? error.message : t('error.previewUnavailable'))
    } finally {
      setBusy(null)
    }
  }

  async function confirmSetup(operation: 'initialize_ledger' | 'install_sidecar') {
    setBusy(`confirm-${operation}`)
    setMessage(null)
    try {
      const result = await confirmOnboardingSetup({
        operation,
        entry_path: preview?.entry_path ?? (selectedEntryPath || null),
        sidecar_main_path: preview?.sidecar_main_path ?? sidecar?.sidecar_main_path ?? null,
        sidecar_write_dir: preview?.sidecar_write_dir ?? sidecar?.sidecar_write_dir ?? null,
        ledger_title: operation === 'initialize_ledger' ? normalizeLedgerTitle(preview?.ledger_title ?? ledgerTitle) : null,
        operating_currency: operation === 'initialize_ledger' ? normalizeOperatingCurrency(preview?.operating_currency ?? operatingCurrency) : null,
        expected_head_sha: preview?.head_sha ?? expectedHead,
      })
      setConfirmResult(result)
      setLedgerCheckState(result.status === 'validation_failed' ? 'failed' : ledgerCheckState)
      setDialog(null)
      await refreshSetupStatus()
      if (result.status === 'success') {
        setGitStatus('ready')
      }
      if (result.status === 'stale') {
        setMessage(t('setup.repositoryChanged'))
      }
    } catch (error) {
      const data = onboardingErrorData<OnboardingConfirmResult>(error)
      if (data) {
        setConfirmResult(data)
      }
      setMessage(error instanceof Error ? error.message : t('error.setupCouldNotContinue'))
    } finally {
      setBusy(null)
    }
  }

  async function cancelSetup() {
    setBusy('cancel')
    setMessage(null)
    try {
      await cancelOnboardingSetup()
      setDialog(null)
      setDiscovery(null)
      setPreview(null)
      setConfirmResult(null)
      setCancelled(true)
      setGitStatus('failed')
      setGitStatusReason('user_cancelled')
      setMessage(t('setup.cancelled'))
    } catch (error) {
      setMessage(error instanceof Error ? error.message : t('setup.cancelFailed'))
    } finally {
      setBusy(null)
    }
  }

  async function chooseAnotherRepository() {
    setBusy('choose-repository')
    setMessage(null)
    try {
      if (gitStatus === 'setting_up') {
        await cancelOnboardingSetup()
      }
      await startGitHubConnect()
    } catch (error) {
      setMessage(gitHubConnectErrorMessage(error))
      setBusy(null)
    }
  }

  async function beginGitHubConnect(mode: "install" | "reconnect" = "install") {
    setBusy('connect-github')
    setMessage(null)
    try {
      await startGitHubConnect(mode)
    } catch (error) {
      setMessage(gitHubConnectErrorMessage(error))
      setBusy(null)
    } finally {
      // Successful starts navigate away before this component can render again.
    }
  }

  function openChat() {
    onReady(
      setupStatus?.welcome_conversation?.id
      ?? confirmResult?.welcome_conversation?.id
      ?? discovery?.welcome_conversation?.id
      ?? null,
    )
  }

  function enterManualEntry() {
    setLastEntryDiscoveryStatus(discovery?.discovery_status ?? null)
    setDiscovery((previous) => previous ? { ...previous, discovery_status: 'no_candidate' } : previous)
  }

  function backToEntryFile() {
    setPreview(null)
    setLedgerCheckState('idle')
    setLedgerCheckAcknowledged(false)
    setShowSidecarReady(false)
    setEntryConfirmed(false)
    if (discovery?.candidates && discovery.candidates.length > 1) {
      setDiscovery({ ...discovery, discovery_status: 'multiple_candidates' })
    } else if (discovery?.candidates && discovery.candidates.length === 1) {
      setDiscovery({ ...discovery, discovery_status: 'one_candidate' })
    }
  }

  function backFromManualEntry() {
    if (lastEntryDiscoveryStatus === 'multiple_candidates' || lastEntryDiscoveryStatus === 'one_candidate') {
      setDiscovery((previous) => previous ? { ...previous, discovery_status: lastEntryDiscoveryStatus } : previous)
      setLastEntryDiscoveryStatus(null)
      return
    }
    void scanRepository()
  }

  function backToLedgerCheckPassed() {
    setPreview(null)
    setLedgerCheckState('passed')
    setLedgerCheckAcknowledged(false)
    setShowSidecarReady(false)
  }

  function backToSidecarExplanation() {
    setPreview(null)
    setLedgerCheckState('passed')
    setLedgerCheckAcknowledged(true)
    setShowSidecarReady(false)
  }

  function chooseAnotherEntryFileAfterFailure() {
    setLedgerCheckState('idle')
    setDiscovery((previous) => previous ? { ...previous, discovery_status: previous.candidates && previous.candidates.length > 1 ? 'multiple_candidates' : 'no_candidate' } : previous)
  }

  function hydrateFromAttempt(attempt: SetupAttempt | null) {
    if (!attempt) return
    if (attempt.discovery_result) {
      setDiscovery(attempt.discovery_result)
      hydrateFromDiscovery(attempt.discovery_result)
    }
    if (attempt.preview_result) {
      setPreview(attempt.preview_result)
      if (attempt.preview_result.operation === 'initialize_ledger') {
        setLedgerTitle(normalizeLedgerTitle(attempt.preview_result.ledger_title))
        setOperatingCurrency(normalizeOperatingCurrency(attempt.preview_result.operating_currency))
      }
    }
  }

  function hydrateFromDiscovery(result: OnboardingDiscoveryResult) {
    const firstPath = result.selected_entry_path ?? result.candidates?.[0]?.path ?? ''
    setSelectedEntryPath(firstPath)
    if (result.discovery_status === 'no_candidate' || result.discovery_status === 'invalid_request') {
      setManualEntryPath(result.selected_entry_path ?? '')
    }
  }

  return (
    <div className="setup-shell">
      <header className="setup-topbar">
        <Brand />
        <div className="setup-topbar__actions">
          {guide && <a
            className="setup-icon-btn"
            href={guide}
            target="_blank"
            rel="noopener noreferrer"
            title={t('setup.help')}
            aria-label={t('setup.help')}
          >
            <HelpCircle size={18} />
          </a>}
          <button className="setup-text-btn" type="button" onClick={onSignOut}>{t('auth.signOut')}</button>
        </div>
      </header>

      <main className="setup-main">
        <Stepper active={activeStep} />

        {loading ? (
          <section className="setup-panel setup-panel--compact">
            <Loader2 className="spin" size={22} />
            <h1>{t('setup.loadingTitle')}</h1>
            <p>{t('setup.loadingBody')}</p>
          </section>
        ) : (
          <section className="setup-panel">
            {callbackNotice && <Notice tone={callbackNotice.tone}>{callbackNotice.text}</Notice>}
            {message && <Notice tone={message.includes('cancelled') ? 'neutral' : 'warn'}>{message}</Notice>}
            {renderScreen()}
            {!(showWelcome && (!gitStatus || gitStatus === 'not_connected')) && gitStatus !== 'setting_up' && gitStatus !== 'ready' && (
              <button className="setup-text-btn" type="button" disabled={Boolean(busy)} onClick={() => void beginGitHubConnect('reconnect')}>
                {t('setup.connectExistingInstallation')}
              </button>
            )}
            <ActivityPanel events={[...(discovery?.events ?? []), ...(preview?.events ?? []), ...(confirmResult?.status ? [{ code: confirmResult.status, severity: confirmResult.status === 'success' ? 'info' : 'warn' }] : [])]} />
          </section>
        )}

        {guide && <footer className="setup-footer">
          <a href={getLandingUrl(window.location.origin, '/privacy', origins)} target="_blank" rel="noopener noreferrer">{t('setup.privacy')}</a>
          <a href={getLandingUrl(window.location.origin, '/security', origins)} target="_blank" rel="noopener noreferrer">{t('setup.security')}</a>
          <a href={guide} target="_blank" rel="noopener noreferrer">{t('setup.documentation')}</a>
        </footer>}
      </main>

      <SetupDialogs
        dialog={dialog}
        busy={busy}
        includeLine={preview?.include_line ?? sidecar?.include_line ?? 'include "agent_inc/main.beancount"'}
        onClose={() => setDialog(null)}
        onCancelSetup={() => void cancelSetup()}
        onConfirmInitialize={() => void confirmSetup('initialize_ledger')}
        onConfirmInstallSidecar={() => void confirmSetup('install_sidecar')}
      />
    </div>
  )

  function renderScreen() {
    if (showWelcome && (!gitStatus || gitStatus === 'not_connected')) return <WelcomeSetupScreen onStart={() => setShowWelcome(false)} onSignOut={onSignOut} />
    if (multipleRepositoryRecovery) return <MultipleRepositoryRecoveryScreen onReconnect={() => void beginGitHubConnect()} onSignOut={onSignOut} />
    if (cancelled || gitStatusReason === 'user_cancelled') return <CancelledSetupScreen onConnect={() => void beginGitHubConnect()} onSignOut={onSignOut} />
    if (!gitStatus || gitStatus === 'not_connected') return <ConnectRepositoryScreen onConnect={() => void beginGitHubConnect()} onCancel={() => setDialog('cancel')} />
    if (gitStatus === 'failed' || gitStatus === 'revoked' || gitStatus === 'suspended') return <ConnectionPendingScreen status={gitStatus} onConnect={() => void beginGitHubConnect()} onCancel={() => setDialog('cancel')} />
    if (gitStatus !== 'setting_up' && gitStatus !== 'ready') return <ConnectionPendingScreen status={gitStatus} onConnect={() => void beginGitHubConnect()} onCancel={() => setDialog('cancel')} />
    if (discovery?.discovery_status === 'repo_unreachable') return <RepositoryUnavailableScreen kind="unreachable" onPrimary={() => void scanRepository()} onSecondary={() => void chooseAnotherRepository()} />
    if (discovery?.discovery_status === 'repo_auth_failed') return <RepositoryUnavailableScreen kind="auth" onPrimary={() => void beginGitHubConnect()} onSecondary={() => setDialog('cancel')} />
    if (confirmResult?.status === 'validation_failed' || ledgerCheckState === 'failed') {
      return (
        <LedgerCheckFailedScreen
          detailsOpen={detailsOpen}
          errorCode={discovery?.error?.code ?? confirmResult?.code ?? 'INVALID_ENTRY_PATH'}
          requestId={discovery?.request_id ?? confirmResult?.request_id ?? 'Unknown'}
          onChooseAnotherEntryFile={chooseAnotherEntryFileAfterFailure}
          onToggleDetails={() => setDetailsOpen((value) => !value)}
        />
      )
    }
    if (confirmResult?.status === 'stale' || discovery?.stale) {
      return (
        <RepositoryChangedScreen
          detailsOpen={detailsOpen}
          expectedHead={confirmResult?.expected_head_sha ?? expectedHead ?? 'Unknown'}
          currentHead={confirmResult?.head_sha ?? discovery?.head_sha ?? 'Unknown'}
          onRescan={() => void scanRepository()}
          onCancel={() => setDialog('cancel')}
          onToggleDetails={() => setDetailsOpen((value) => !value)}
        />
      )
    }
    if (busy === 'scan' || (!discovery && !preview)) return <ScanningRepositoryScreen repositoryName={repositoryName} scanningCandidates={busy === 'scan'} />
    if (ledgerCheckState === 'running') return <RunningLedgerCheckScreen />
    if (ledgerCheckState === 'passed' && !ledgerCheckAcknowledged) {
      return (
        <LedgerCheckPassedScreen
          onNext={() => {
            setLedgerCheckAcknowledged(true)
            if (discovery?.sidecar?.status === 'configured') setShowSidecarReady(true)
          }}
          onBack={backToEntryFile}
        />
      )
    }
    if (showSidecarReady) return <SidecarReadyScreen discovery={discovery} setupStatus={setupStatus} selectedEntryPath={selectedEntryPath} onFinish={() => setShowSidecarReady(false)} onBack={backToEntryFile} />
    if (workspaceReady) {
      return (
        <WorkspaceReadyScreen
          repositoryName={repositoryName}
          setupStatus={setupStatus}
          confirmResult={confirmResult}
          preview={preview}
          selectedEntryPath={selectedEntryPath}
          sidecar={sidecar}
          onOpenChat={openChat}
        />
      )
    }
    if (preview?.operation === 'initialize_ledger') return <InitializePreviewScreen preview={preview} onConfirm={() => setDialog('initialize_ledger')} onBack={() => setPreview(null)} />
    if (preview?.operation === 'install_sidecar') return <SidecarPreviewScreen preview={preview} sidecar={sidecar} selectedEntryPath={selectedEntryPath} onInstall={() => setDialog('install_sidecar')} onBack={backToSidecarExplanation} />
    if (discovery?.discovery_status === 'clean_repo') {
      return (
        <CleanRepositoryScreen
          ledgerTitle={ledgerTitle}
          operatingCurrency={operatingCurrency}
          onLedgerTitleChange={setLedgerTitle}
          onOperatingCurrencyChange={setOperatingCurrency}
          onPreviewInitialize={() => void requestPreview('initialize_ledger')}
          onChooseAnotherRepository={() => void chooseAnotherRepository()}
          busy={busy}
        />
      )
    }
    if (discovery?.discovery_status === 'one_candidate') {
      if (entryConfirmed && discovery.sidecar?.status === 'missing' && setupStatus?.setup_attempt?.stage === 'sidecar_required') {
        return <SidecarMissingScreen entryPath={selectedEntryPath || discovery?.selected_entry_path || 'data/main.beancount'} sidecar={sidecar} busy={busy} onPreview={() => void requestPreview('install_sidecar')} onBack={backToLedgerCheckPassed} />
      }
      const path = discovery?.selected_entry_path ?? selectedCandidate?.path ?? ''
      return <OneCandidateScreen candidate={selectedCandidate} path={path} busy={busy} onUse={() => void submitEntry(path)} onChooseAnotherPath={enterManualEntry} />
    }
    if (discovery?.discovery_status === 'multiple_candidates') {
      return (
        <MultipleCandidatesScreen
          repositoryName={repositoryName}
          candidates={candidates}
          selectedEntryPath={selectedEntryPath}
          busy={busy}
          onSelect={setSelectedEntryPath}
          onManualEntry={enterManualEntry}
          onConfirm={() => void submitEntry(selectedEntryPath)}
        />
      )
    }
    if (discovery?.discovery_status === 'no_candidate' || discovery?.discovery_status === 'invalid_request') {
      return (
        <ManualEntryScreen
          manualEntryPath={manualEntryPath}
          backLabel={lastEntryDiscoveryStatus ? t('setup.back') : t('setup.rescanRepository')}
          busy={busy}
          onChange={setManualEntryPath}
          onCheck={() => void submitEntry(manualEntryPath)}
          onBack={backFromManualEntry}
          onChooseAnotherRepository={() => void chooseAnotherRepository()}
        />
      )
    }
    return (
      <SetupFailedScreen
        detailsOpen={detailsOpen}
        errorCode={discovery?.error?.code ?? preview?.code ?? confirmResult?.code ?? 'Unknown'}
        requestId={discovery?.request_id ?? preview?.request_id ?? confirmResult?.request_id ?? 'Unknown'}
        onRetry={() => void scanRepository()}
        onToggleDetails={() => setDetailsOpen((value) => !value)}
      />
    )
  }

}

function defaultOperatingCurrency(): string {
  const locale = navigator.languages?.[0] ?? navigator.language
  if (!locale) return DEFAULT_OPERATING_CURRENCY
  const localeParts = locale.split('-')
  const region = localeParts[localeParts.length - 1]?.toUpperCase()
  const currencyByRegion: Record<string, string> = {
    AU: 'AUD',
    CA: 'CAD',
    CH: 'CHF',
    CN: 'CNY',
    DE: 'EUR',
    ES: 'EUR',
    FR: 'EUR',
    GB: 'GBP',
    HK: 'HKD',
    IT: 'EUR',
    JP: 'JPY',
    KR: 'KRW',
    SG: 'SGD',
    TW: 'TWD',
    US: 'USD',
  }
  return region ? currencyByRegion[region] ?? DEFAULT_OPERATING_CURRENCY : DEFAULT_OPERATING_CURRENCY
}

function normalizeLedgerTitle(value: string | null | undefined): string {
  const title = (value ?? '').trim()
  return title ? title.slice(0, 80) : DEFAULT_LEDGER_TITLE
}

function normalizeOperatingCurrency(value: string | null | undefined): string {
  const currency = (value ?? '').trim().toUpperCase()
  if (!currency) return DEFAULT_OPERATING_CURRENCY
  return currency
}

function onboardingErrorData<T>(error: unknown): T | null {
  return error instanceof ApiResponseError ? error.data as T | null : null
}

function gitHubConnectErrorMessage(error: unknown): string {
  if (error instanceof ApiResponseError && error.data && typeof error.data === 'object') {
    const record = error.data as Record<string, unknown>
    const code = typeof record.code === 'string' ? record.code : null
    const requestId = typeof record.request_id === 'string' ? record.request_id : null
    if (code) return githubOnboardingFailureText(code, requestId)
  }
  return error instanceof Error ? error.message : t('setup.restartRepositoryFailed')
}
