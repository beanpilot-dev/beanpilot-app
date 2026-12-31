import { FormEvent, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { BookOpen, Check, Clock3, Cloud, ExternalLink, Eye, FilePenLine, KeyRound, X } from 'lucide-react'
import { ApprovalActivity } from '../hooks/useApprovalActivity'
import { Dialog } from './Dialog'
import { McpInformationPanel, McpInformationWindow, openMcpInformationWindow, closeMcpInformationWindow } from './McpInformationWindow'
import type { McpInformationTarget, McpInformationValues } from './McpInformationWindow'
import { getInitialLocale, t } from '../i18n'
import { getDocumentationUrl, getLandingUrl, useAppOrigins } from '../lib/host'
import type { AppOrigins } from '../api/contracts/app'
import { canPropose } from '../hooks/useMcpLedger'
import type { McpCapabilities, McpConnectionSummary, McpSetup } from '../api/contracts/mcp'
import { getMcpSetup, createMcpOAuthClient, changeMcpOAuthClient, issueMcpDeveloperToken, revokeMcpToken } from '../api/mcp'

export interface InformationDisplay {
  mode: 'window' | 'inline'
  target: McpInformationTarget | null
  requestId: number
}

export function createInformationDisplay(target: McpInformationTarget | null, requestId: number): InformationDisplay {
  return target
    ? { mode: 'window', target, requestId }
    : { mode: 'inline', target: null, requestId }
}

export function isInformationDisplayActive(
  display: InformationDisplay,
  currentRequestId: number,
  currentTarget: McpInformationTarget | null,
): boolean {
  if (currentRequestId !== display.requestId) return false
  if (display.mode === 'window') {
    return Boolean(display.target && currentTarget === display.target && !display.target.window.closed)
  }
  return true
}

export function resolveMcpDocumentationUrl(documentationUrl: string | null | undefined, origin: string, config?: AppOrigins | null): string | undefined {
  return getDocumentationUrl(documentationUrl) ?? getLandingUrl(origin, '/guide#mcp', config)
}

export function tokenScopes(capabilities: McpCapabilities, access: 'read' | 'reviewed_write'): string[] {
  if (access === 'read' || !canPropose(capabilities)) return ['ledger:read']
  const scopes = ['ledger:read', 'ledger:propose']
  return scopes
}

export function McpAccessContent({ connection, repositoryName, csrf, onClose, capabilities }: {
  connection: McpConnectionSummary
  repositoryName: string | null
  csrf: string
  onClose: () => void
  capabilities?: McpCapabilities
}) {
  const approvals = useContext(ApprovalActivity)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const [setup, setSetup] = useState<McpSetup | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [preferredAuth, setPreferredAuth] = useState<'oauth' | 'token'>('oauth')
  const oauth = capabilities?.oauth && setup?.oauth_available
  const token = capabilities?.developer_token
  const mode = oauth && (!token || preferredAuth === 'oauth') ? 'oauth' : 'token'
  const reviewedWrite = capabilities && canPropose(capabilities)
  const [callback, setCallback] = useState('')
  const [access, setAccess] = useState<'read' | 'reviewed_write'>('read')
  const [clientType, setClientType] = useState<'cloud' | 'public'>('cloud')
  const [days, setDays] = useState(30)
  const [information, setInformation] = useState<McpInformationTarget | null>(null)
  const [inlineInformation, setInlineInformation] = useState(false)
  const [values, setValues] = useState<McpInformationValues>({ endpoint: connection.endpoint })
  const [informationPending, setInformationPending] = useState(false)
  const informationRef = useRef<McpInformationTarget | null>(null)
  const informationTokenRef = useRef(0)
  const dismissInformation = useCallback(() => {
    informationTokenRef.current += 1
    const target = informationRef.current
    informationRef.current = null
    setInformation(null)
    setInlineInformation(false)
    setValues({ endpoint: connection.endpoint })
    setInformationPending(false)
    if (target) closeMcpInformationWindow(target)
  }, [connection.endpoint])
  const dismissTarget = useCallback((target: McpInformationTarget) => {
    if (informationRef.current === target) dismissInformation()
  }, [dismissInformation])
  useEffect(() => () => {
    informationTokenRef.current += 1
    if (informationRef.current) {
      closeMcpInformationWindow(informationRef.current)
      informationRef.current = null
    }
  }, [])
  function isInformationActive(display: InformationDisplay): boolean {
    return isInformationDisplayActive(display, informationTokenRef.current, informationRef.current)
  }
  function showInformation(next: McpInformationValues, pending = false): InformationDisplay {
    dismissInformation()
    const requestId = ++informationTokenRef.current
    const display = createInformationDisplay(openMcpInformationWindow(), requestId)
    if (display.mode === 'inline') {
      informationRef.current = null
      setInformation(null)
      setInlineInformation(true)
      setValues(next)
      setInformationPending(pending)
      return display
    }
    informationRef.current = display.target
    setInformation(display.target)
    setInlineInformation(false)
    setValues(next)
    setInformationPending(pending)
    return display
  }
  const [confirm, setConfirm] = useState<{ kind: 'rotate' | 'revoke' | 'token'; id: string } | null>(null)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    let active = true
    queueMicrotask(() => {
      if (!active) return
      void getMcpSetup(connection.id).then(result => {
        if (!active) return
        setSetup(result)
        setError('')
      }).catch(() => { if (active) setError(t('mcpSetup.error')) })
    })
    return () => { active = false }
  }, [connection.id, refresh])
  async function execute(action: () => Promise<void>) {
    if (busy) return
    setBusy(true); setError('')
    try { await action(); approvals?.refresh?.(); setRefresh(value => value + 1) }
    catch { dismissInformation(); setError(t('mcpProfile.error')) }
    finally { setBusy(false) }
  }
  function create(event: FormEvent) {
    event.preventDefault()
    if (busy || !setup || !csrf || !capabilities || (!oauth && !token) || credentialVisible) return
    if (access === 'reviewed_write' && !reviewedWrite) return
    const display = showInformation({ endpoint: setup.endpoint }, true)
    void execute(async () => {
      if (mode === 'oauth') {
        const result = await createMcpOAuthClient(connection.id, csrf, { name: connection.label || 'MCP client', redirect_uri: callback, access, client_type: clientType })
        if (isInformationActive(display)) setValues({ endpoint: setup.endpoint, clientId: result.client_id, clientSecret: result.client_secret, callback, publicClient: clientType === 'public' })
      } else {
        const result = await issueMcpDeveloperToken(connection.id, csrf, { scopes: tokenScopes(capabilities, access), expires_in_days: days })
        if (isInformationActive(display)) setValues({ endpoint: setup.endpoint, token: result.token })
      }
      setAcknowledged(true); setInformationPending(false)
    })
  }
  const credentialVisible = Boolean(informationPending || values.token || values.clientSecret)
  const configured = acknowledged || Boolean(setup?.clients.length || setup?.tokens.length)
  useEffect(() => { headingRef.current?.focus() }, [configured])
  useEffect(() => {
    if (!credentialVisible && !busy) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [credentialVisible, busy])
  useEffect(() => {
    if (!inlineInformation && !credentialVisible) return
    const clearOnPageHide = () => dismissInformation()
    window.addEventListener('pagehide', clearOnPageHide)
    return () => window.removeEventListener('pagehide', clearOnPageHide)
  }, [inlineInformation, credentialVisible, dismissInformation])
  function closeDialog() {
    if (busy) return
    if ((values.token || values.clientSecret) && !window.confirm(t('mcpSetup.discardHelp'))) return
    dismissInformation(); onClose()
  }
  function confirmation(kind: 'rotate' | 'revoke' | 'token', id: string) {
    if (confirm?.kind !== kind || confirm.id !== id) return null
    return <div role="group" className="mcp-access__confirmation" aria-label={t('mcpSetup.confirm')}>
      <p>{kind === 'rotate' ? t('mcpSetup.confirmRotate') : t('mcpSetup.confirmRevoke')}</p>
      <div className="mcp-access__actions">
        <button type="button" className="workspace-button" disabled={busy} onClick={() => setConfirm(null)}>{t('mcpSetup.cancel')}</button>
        <button type="button" className="workspace-button workspace-button--danger" disabled={busy || !csrf} onClick={() => {
          const display = kind === 'rotate' ? showInformation({ endpoint: setup?.endpoint || connection.endpoint }, true) : null
          void execute(async () => {
            if (kind === 'token') await revokeMcpToken(connection.id, id, csrf)
            else {
              const result = await changeMcpOAuthClient(connection.id, id, csrf, kind)
              if (kind === 'rotate' && display && isInformationActive(display)) {
                setValues({ endpoint: setup?.endpoint || connection.endpoint, clientId: result.client_id, clientSecret: result.client_secret, callback: setup?.clients.find(client => client.client_id === id)?.redirect_uris[0] })
                setInformationPending(false)
              }
            }
            setConfirm(null)
          })
        }}>{t('mcpSetup.confirm')}</button>
      </div>
    </div>
  }
  const origins = useAppOrigins()
  const documentationUrl = setup ? resolveMcpDocumentationUrl(setup.documentation_url, window.location.origin, origins) : null
  const identity = {
    name: connection.label || t('mcpConnections.defaultLabel'),
    repository: repositoryName ?? t('mcpConnections.repositoryUnavailable'),
    branch: connection.branch,
  }
  const editing = !configured && (oauth || token) && connection.status === 'active'
  const viewEndpoint = setup && <button type="button" className="model-link" disabled={busy || credentialVisible}
    onClick={() => showInformation({ endpoint: setup.endpoint })}>
    {t('mcpProfile.viewInformation')}<ExternalLink size={15} aria-hidden="true" />
  </button>
  return <>
    <Dialog labelledBy="mcp-access-title" className="mcp-profile-dialog" busy={busy} onClose={closeDialog}>
      <div className="mcp-profile">
        <header className="mcp-profile-dialog__heading">
          <h2 id="mcp-access-title" ref={headingRef} tabIndex={-1}>
            <span className="visually-hidden">{configured ? t('mcpSetup.manageView') : t('mcpSetup.setupView')} · </span>
            <bdi>{identity.name}</bdi>
          </h2>
          <button type="button" className="icon-btn" disabled={busy} onClick={closeDialog}
            title={t('mcpSetup.close')} aria-label={t('mcpSetup.close')}><X size={19} aria-hidden="true" /></button>
        </header>
        {error && <div role="alert" className="mcp-profile__error">
          <p>{error}</p>
          <button type="button" className="model-link" disabled={busy} onClick={() => setRefresh(value => value + 1)}>{t('mcpApproval.retry')}</button>
        </div>}
        {information && <div className="mcp-profile__information-notice">
          <span>{t('mcpProfile.informationOpen')}</span>
          <button type="button" className="model-link" onClick={() => information.window.focus()}>{t('mcpProfile.viewInformation')}</button>
        </div>}
        {inlineInformation && <section className="mcp-profile__inline-info" aria-label={t('mcpProfile.information')}>
          <div className="mcp-profile__information-notice" role="status">{t('mcpProfile.windowBlockedFallback')}</div>
          <McpInformationPanel values={values} identity={identity} pending={informationPending} onDismiss={dismissInformation} />
        </section>}
        {!setup && !error && <p role="status">{t('mcpSetup.loading')}</p>}
        {setup && <>
          {!oauth && !token && <p className="mcp-profile__notice">{t('mcpConnections.activeUnavailable')}</p>}
          <div>
            <div className="settings-row">
              <BookOpen size={18} aria-hidden="true" />
              <div>
                <strong>{t('mcpSetup.consentTarget')}</strong>
                <small><bdi>{identity.repository}</bdi> / <bdi>{identity.branch}</bdi></small>
              </div>
              {viewEndpoint}
            </div>
            {!editing && <div className="settings-row">
              <Clock3 size={18} aria-hidden="true" />
              <div>
                <strong>{t('mcpSetup.lastUsed')}</strong>
                <small>{setup.last_used_at
                  ? <time dateTime={setup.last_used_at}>{new Date(setup.last_used_at).toLocaleString(getInitialLocale())}</time>
                  : t('mcpSetup.neverUsed')}</small>
              </div>
            </div>}
          </div>
          {editing ? <form onSubmit={create} className="mcp-profile__content">
            <fieldset disabled={busy || !csrf || credentialVisible}>
              <legend className="visually-hidden">{t('mcpSetup.setupView')}</legend>
              <div>
                <div className="mcp-profile__methods" role="group" aria-label={t('mcpProfile.authentication')}>
                  {oauth && <button type="button" aria-pressed={mode === 'oauth'} onClick={() => setPreferredAuth('oauth')}>
                    <Cloud size={17} aria-hidden="true" />{t('mcpProfile.authOptionOAuth')}
                  </button>}
                  {token && <button type="button" aria-pressed={mode === 'token'} onClick={() => setPreferredAuth('token')}>
                    <KeyRound size={17} aria-hidden="true" />{t('mcpProfile.authOptionToken')}
                  </button>}
                </div>
                <small>{oauth && token && <>{t('mcpProfile.authModeGuide')} </>}
                  {mode === 'oauth' ? t('mcpProfile.oauthHelp') : t('mcpProfile.bearerHelp')}</small>
              </div>
              {mode === 'oauth' ? <>
                <label>{t('mcpSetup.callback')}
                  <input type="url" value={callback} required maxLength={2048} onChange={event => setCallback(event.target.value)} placeholder="https://…" />
                  <small>{t('mcpSetup.callbackHelp')}</small>
                </label>
                <label>{t('mcpSetup.type')}
                  <select value={clientType} onChange={event => setClientType(event.target.value as typeof clientType)}>
                    <option value="cloud">{t('mcpSetup.cloud')}</option>
                    <option value="public">{t('mcpSetup.public')}</option>
                  </select>
                </label>
              </> : <label>{t('mcpSetup.days')}
                <select value={days} onChange={event => setDays(Number(event.target.value))}>
                  <option value={7}>{t('mcpSetup.days7')}</option>
                  <option value={30}>{t('mcpSetup.days30')}</option>
                  <option value={90}>{t('mcpSetup.days90')}</option>
                </select>
              </label>}
              <section aria-labelledby="mcp-permissions">
                <h3 id="mcp-permissions">{t('mcpSetup.permission')}</h3>
                <div className="settings-row">
                  <Eye size={18} aria-hidden="true" />
                  <div><strong>{t('mcpConsent.read')}</strong><small>{t('mcpConsent.readDetail')}</small></div>
                  <Check size={17} aria-hidden="true" />
                </div>
                {reviewedWrite && <label className="settings-row">
                  <FilePenLine size={18} aria-hidden="true" />
                  <span><strong>{t('mcpConsent.propose')}</strong><small>{t('mcpSetup.approve')}</small></span>
                  <input type="checkbox" checked={access === 'reviewed_write'} onChange={event => setAccess(event.target.checked ? 'reviewed_write' : 'read')} />
                </label>}
              </section>
              <div className="mcp-profile__actions">
                <button type="button" className="model-link model-link--quiet" onClick={closeDialog}>{t('mcpSetup.cancel')}</button>
                <button className="workspace-button workspace-button--primary" type="submit">
                  {busy ? t('auth.pleaseWait') : mode === 'oauth' ? t('mcpSetup.generate') : t('mcpProfile.issue')}
                </button>
              </div>
            </fieldset>
          </form> : <div className="mcp-profile__content">
            {setup.clients.length > 0 && <section>
              <h3>{t('mcpSetup.clients')}</h3>
              {setup.clients.map(client => <article className="settings-row mcp-access__row" key={client.client_id}>
                <Cloud size={18} aria-hidden="true" />
                <div>
                  <strong><bdi>{client.name}</bdi> · {t(`mcpSetup.${client.status}`)}</strong>
                  <small>{client.scopes.includes('ledger:propose') ? t('mcpSetup.write') : t('mcpSetup.read')}</small>
                </div>
                <div className="mcp-access__actions">
                  <button type="button" className="model-link" disabled={busy || credentialVisible}
                    onClick={() => showInformation({ endpoint: setup.endpoint, clientId: client.client_id, callback: client.redirect_uris[0], publicClient: client.auth_method === 'none' })}>
                    {t('mcpSetup.details')}
                  </button>
                  {client.status !== 'revoked' && connection.status === 'active' && <>
                    {oauth && client.auth_method !== 'none' && <button type="button" className="model-link" disabled={busy || credentialVisible}
                      onClick={() => setConfirm({ kind: 'rotate', id: client.client_id })}>{t('mcpSetup.rotate')}</button>}
                    <button type="button" className="model-link model-link--danger" disabled={busy || credentialVisible}
                      onClick={() => setConfirm({ kind: 'revoke', id: client.client_id })}>{t('mcpSetup.revoke')}</button>
                  </>}
                </div>
                {confirmation('rotate', client.client_id)}{confirmation('revoke', client.client_id)}
              </article>)}
            </section>}
            {setup.tokens.length > 0 && <section>
              <h3>{t('mcpSetup.tokens')}</h3>
              {setup.tokens.map(item => <article className="settings-row mcp-access__row" key={item.id}>
                <KeyRound size={18} aria-hidden="true" />
                <div>
                  <strong><code>{item.token_prefix}…</code> · {t(`mcpSetup.${item.status}`)}</strong>
                  <small>{item.scopes.includes('ledger:propose') ? t('mcpSetup.write') : t('mcpSetup.read')}</small>
                  <small>{t('mcpApproval.expires')} · <time dateTime={item.expires_at}>
                    {new Date(item.expires_at).toLocaleString(getInitialLocale())}
                  </time></small>
                </div>
                {item.status === 'active' && <div className="mcp-access__actions">
                  <button className="model-link model-link--danger" type="button" disabled={busy || credentialVisible}
                    onClick={() => setConfirm({ kind: 'token', id: item.id })}>{t('mcpSetup.revoke')}</button>
                </div>}
                {confirmation('token', item.id)}
              </article>)}
            </section>}
            <small>{t('mcpProfile.reconfigure')}</small>
          </div>}
          {documentationUrl && <a className="model-link model-link--quiet" href={documentationUrl} target="_blank" rel="noopener noreferrer">
            {t('mcpSetup.guide')}<ExternalLink size={15} aria-hidden="true" />
          </a>}
        </>}
      </div>
    </Dialog>
    {information && <McpInformationWindow target={information} values={values} identity={identity} pending={informationPending} onDismiss={dismissTarget} />}
  </>
}
