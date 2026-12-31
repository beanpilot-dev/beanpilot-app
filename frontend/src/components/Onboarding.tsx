import { ArrowRight, ArrowUpRight, Cable, Eye, Github, Loader2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { cancelOnboardingSetup, confirmEntryFile, confirmOnboardingSetup, discoverWorkspaceRepository, getOnboardingStatus, previewOnboardingSetup } from '../api/onboarding'
import { startGitHubConnect } from '../api/workspace'
import { ledgerError } from '../api/ledger-access'
import type { OnboardingDiscoveryResult, OnboardingPreviewResult, OnboardingStatus } from '../api/contracts/onboarding'
import { ApiResponseError } from '../api/http'
import { ActivityPanel, FileOption, githubOnboardingFailureText, Notice, Stepper, useCallbackNotice } from './onboarding/SetupPrimitives'
import { CleanRepositoryScreen, InitializePreviewScreen, MultipleRepositoryRecoveryScreen, RepositoryLine } from './onboarding/SetupScreens'
import { LedgerCheck, LedgerIdentity } from './LedgerSummary'
import { t } from '../i18n'
import { SetupShell } from './SetupShell'
import { GitHubDisconnect } from './GitHubDisconnect'

interface Props {
  onReady: (destination: '/' | '/mcp') => void
  onSignOut: () => void
  canConnect: boolean
}

type Ready = { entry: string; head: string; balance: boolean; initialized: boolean }
const initialTitle = 'Personal Ledger'

export function Onboarding({ onReady, onSignOut, canConnect }: Props) {
  const [callbackParams, setCallbackParams] = useState(() => new URLSearchParams(window.location.search))
  const callback = useCallbackNotice(callbackParams)
  const [status, setStatus] = useState<OnboardingStatus>()
  const [discovery, setDiscovery] = useState<OnboardingDiscoveryResult>()
  const [preview, setPreview] = useState<OnboardingPreviewResult>()
  const [ready, setReady] = useState<Ready>()
  const [entry, setEntry] = useState('')
  const [manual, setManual] = useState(false)
  const [ledgerTitle, setTitle] = useState(initialTitle)
  const titleTarget = useRef<string>()
  const [busy, setBusy] = useState('load')
  const [message, setMessage] = useState('')
  const [reload, setReload] = useState(0)
  const submitting = useRef(false)
  const panel = useRef<HTMLElement>(null)
  const repo = status?.repository
  const reservedName = status?.reserved_repository?.full_name ?? repo?.full_name
  const settingUp = status?.workspace.integration_status === 'setting_up'
  const csrf = status?.csrf_token ?? ''
  const accessId = status?.access_id ?? ''
  const candidates = (discovery?.candidates ?? []).filter(item =>
    item.validation?.status === 'valid' || item.validation?.status === 'balance_errors')
  const available = discovery?.discovery_status === 'one_candidate' ? candidates.filter(c => c.path === discovery.selected_entry_path) : candidates

  useEffect(() => {
    if (busy) return
    const target = panel.current?.querySelector<HTMLElement>('[role="alert"],h1')
    if (!target) return
    target.tabIndex = -1
    target.focus({ preventScroll: true })
    target.closest('.setup-shell')?.scrollTo(0, 0)
  }, [busy, preview, ready])

  useEffect(() => {
    let current = true
    const url = new URL(window.location.href)
    for (const key of ['onboarding_status', 'onboarding_reason', 'github_status', 'github_reason', 'request_id']) {
      url.searchParams.delete(key)
    }
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
    setBusy('load')
    setStatus(undefined)
    setPreview(undefined)
    setDiscovery(undefined)
    void getOnboardingStatus().then(async next => {
      if (!current) return
      const target = JSON.stringify([next.workspace.id, next.repository?.full_name, next.repository?.branch])
      if (target !== titleTarget.current) setTitle(initialTitle)
      titleTarget.current = target
      setStatus(next)
      if (next.workspace.integration_status === 'ready') return onReady('/')
      if (next.workspace.integration_status !== 'setting_up') return
      setBusy('scan')
      const result = await discoverWorkspaceRepository(next.csrf_token, next.access_id)
      if (!current) return
      setDiscovery(result)
      const selected = result.selected_entry_path ?? ''
      setEntry(selected)
      setManual(result.discovery_status === 'no_candidate')
      if (result.status !== 'ok') setMessage(t('access.unavailable'))
    }).catch(error => { if (current) setMessage(ledgerError(error)) })
      .finally(() => { if (current) setBusy('') })
    return () => { current = false }
  }, [reload])

  async function perform(name: string, operation: () => Promise<void>) {
    if (submitting.current) return
    submitting.current = true
    setBusy(name)
    setMessage('')
    try {
      await operation()
    } catch (error) {
      if (name === 'confirm') {
        // Claiming a preview consumes its access ID even if Git rejects the
        // write. Reload the binding before offering any further operation.
        setStatus(undefined)
        setPreview(undefined)
        setReload(value => value + 1)
      }
      setMessage(name === 'connect' ? gitHubConnectErrorMessage(error) : ledgerError(error, name === 'confirm'))
    } finally {
      submitting.current = false
      setBusy('')
    }
  }

  const connect = (mode: 'install' | 'reconnect') => void perform('connect', async () => {
    if (settingUp) {
      try {
        await cancelOnboardingSetup(csrf, accessId)
      } catch (error) {
        // The live check can already have retired this setup. Never cancel a
        // replacement selection or start a new flow over a completed ledger.
        if (!(error instanceof ApiResponseError) || error.status !== 409) throw error
        const current = await getOnboardingStatus()
        if (current.workspace.id !== status?.workspace.id ||
          !['revoked', 'suspended', 'failed', 'not_connected'].includes(current.workspace.integration_status)) throw error
      }
    }
    await startGitHubConnect(mode)
  })

  function renderScreen() {
    if (busy === 'load' || busy === 'scan') return <div className="setup-content" role="status">
      <h1><Loader2 className="spin" size={22} aria-hidden="true"/>
        {busy === 'scan' ? t('setup.checkingCandidates') : t('setup.loadingTitle')}</h1>
      {repo && <p>{repo.full_name}</p>}
    </div>
    if (!status) return null
    if (settingUp && !discovery) return <div className="setup-actions">
      <button className="link" type="button" onClick={() => connect('reconnect')}>{t('access.selectOther')}</button>
    </div>
    if (!settingUp) {
      if (status.workspace.integration_status_reason === 'select_exactly_one_repository') {
        return <MultipleRepositoryRecoveryScreen onReconnect={() => connect('reconnect')}
          onInstall={() => connect('install')} />
      }
      return <div className="setup-content">
        <h1>{t('access.connect')}</h1>
        <div className="access-list">
          <div className="ledger-row"><Github size={19} aria-hidden="true"/><div>
            <b>{t('access.githubScope')}</b><small>{t('access.githubScopeHint')}</small></div></div>
          <div className="ledger-row"><Eye size={19} aria-hidden="true"/><div>
            <b>{t('access.default')}</b><small>{t('access.defaultHint')}</small></div></div>
        </div>
        <div className="setup-actions">
          <button className="link" onClick={() => connect('reconnect')}>{t('access.reconnect')}</button>
          <button className="workspace-button workspace-button--primary" onClick={() => connect('install')}>
            <ArrowUpRight size={16} aria-hidden="true"/>{t('setup.installGithubApp')}</button>
        </div>
      </div>
    }
    if (ready) return <div className="setup-content">
      <h1>{t('access.ready')}</h1>
      <LedgerIdentity hosted name={repo?.full_name ?? t('access.repository')} branch={repo?.branch} entry={ready.entry} revision={ready.head}>
        <LedgerCheck passed={!ready.balance} balance={ready.balance}/>
      </LedgerIdentity>
      {ready.balance && <p className="access-error" role="alert">{t('access.balanceHint')}</p>}
      <div className="ledger-row">
        <Eye size={19} aria-hidden="true"/>
        <div><b>{t('access.write')}</b><small>{ready.initialized ? t('access.initialized') : t('access.readonlyHint')}</small></div>
      </div>
      <div className="setup-actions">
        {canConnect && <button className="link" onClick={() => onReady('/mcp')}><Cable size={17} aria-hidden="true"/>{t('access.mcp')}</button>}
        <button className="workspace-button workspace-button--primary" onClick={() => onReady('/')}>
          <ArrowRight size={16} aria-hidden="true"/>{t('access.go')}</button>
      </div>
    </div>
    const canInitialize = repo?.contents === 'write' && repo.user_permission === 'write'
    if (preview) return <InitializePreviewScreen canInitialize={canInitialize} preview={preview} repository={repo} onBack={() => setPreview(undefined)}
      onConfirm={() => void perform('confirm', async () => {
        const result = await confirmOnboardingSetup(csrf, preview.preview_id)
        if (result.status !== 'success' || !result.head_sha || !result.entry_path || result.entry_path !== preview.entry_path
          || result.sidecar_main_path || result.sidecar_write_dir) throw new Error()
        setReady({ entry: result.entry_path, head: result.head_sha, balance: false, initialized: true })
      })} />
    if (discovery?.discovery_status === 'clean_repo') return <>
      {!canInitialize && <Notice tone="warn">{t('access.denied')}</Notice>}
      <CleanRepositoryScreen ledgerTitle={ledgerTitle} repository={repo} busy={busy || null}
        onLedgerTitleChange={setTitle} onChooseAnotherRepository={() => connect('reconnect')}
        onPreviewInitialize={() => void perform('initialize_ledger', async () =>
          setPreview(await previewOnboardingSetup(csrf, accessId, ledgerTitle.trim())))} />
    </>
    return <form className="setup-content" onSubmit={event => {
      event.preventDefault()
      if (!entry.trim()) return
      void perform('check', async () => {
        const result = await confirmEntryFile(csrf, accessId, entry.trim(), discovery?.head_sha)
        if (!result.ready || !result.head_sha || !result.selected_entry_path) throw new Error()
        setReady({ entry: result.selected_entry_path, head: result.head_sha,
          balance: result.validation_status === 'balance_errors', initialized: false })
      })
    }}>
      <h1>{t('access.entry')}</h1>
      {repo && <RepositoryLine repository={repo.full_name} branch={repo.branch}/>}
      {!available.length && <p>{t('access.noMatch')}</p>}
      <div className="file-box">
        {available.map(candidate => <FileOption key={candidate.path} candidate={candidate}
          selected={!manual && entry === candidate.path} recommended={candidate.path === discovery?.selected_entry_path}
          onSelect={() => { setManual(false); setEntry(candidate.path) }} />)}
        {manual || !available.length ? <label className="setup-field"><span>{t('access.entryPath')}</span>
          <input required autoFocus={manual} value={entry} onChange={event => setEntry(event.target.value)} placeholder="data/main.beancount" maxLength={300} />
        </label> : null}
      </div>
      <div className="setup-actions">
        {!manual && !!available.length && <button type="button" className="link setup-manual-entry"
          onClick={() => { setManual(true); setEntry('') }}>{t('access.manualEntry')}</button>}
        <button className="link quiet" type="button" onClick={() => connect('reconnect')}>{t('access.selectOther')}</button>
        <button className="workspace-button workspace-button--primary" disabled={!entry.trim()}>
          {busy === 'check' ? <Loader2 className="spin" size={16} aria-hidden="true"/> : <ArrowRight size={16} aria-hidden="true"/>}
          {t('access.confirmEntry')}</button>
      </div>
    </form>
  }

  const release = !busy && !ready && reservedName && <GitHubDisconnect accessId={accessId}
    csrfToken={csrf} repository={reservedName} onRefresh={() => {
      setBusy('load')
      setCallbackParams(new URLSearchParams())
      setMessage('')
      setStatus(undefined)
      setReload(value => value + 1)
    }} />
  const releaseInFooter = settingUp && discovery && release

  return <SetupShell onSignOut={onSignOut} footer={releaseInFooter}>
    <main className="setup-main">
      <Stepper active={ready ? 'check' : settingUp ? 'entry' : 'connect'} />
      <section className="setup-panel" aria-busy={!!busy} ref={panel}>
        {callback && !settingUp && <Notice tone={callback.tone}>{callback.text}</Notice>}
        {message && <div role="alert"><Notice tone="warn">{message}</Notice>
          <button className="link" disabled={!!busy} onClick={() => {
            setMessage('')
            setReload(value => value + 1)
          }}>{t('access.retry')}</button>
          <ActivityPanel events={discovery?.events ?? []} /></div>}
        <fieldset className="setup-body" disabled={!!busy}>{renderScreen()}</fieldset>
        {busy && !['load', 'scan'].includes(busy) && <p role="status" className="ledger-note">{t('access.working')}</p>}
        {release && !releaseInFooter && <div className="setup-retained-connection">
          <span>{reservedName}</span>{release}
        </div>}
      </section>
    </main>
  </SetupShell>
}

function gitHubConnectErrorMessage(error: unknown): string {
  if (error instanceof ApiResponseError && error.data && typeof error.data === 'object') {
    const record = error.data as Record<string, unknown>
    const code = typeof record.code === 'string' ? record.code : null
    const requestId = typeof record.request_id === 'string' ? record.request_id : null
    if (code) return githubOnboardingFailureText(code, requestId)
  }
  return t('setup.restartRepositoryFailed')
}
