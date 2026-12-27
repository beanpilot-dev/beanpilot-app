import { FormEvent, useCallback, useEffect, useRef, useState } from 'react'
import { Dialog } from './Dialog'
import { McpInformationPanel, McpInformationWindow, openMcpInformationWindow, closeMcpInformationWindow } from './McpInformationWindow'
import type { McpInformationTarget, McpInformationValues } from './McpInformationWindow'
import { t } from '../i18n'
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
  if (capabilities.scopes.includes('ledger:execute')) scopes.push('ledger:execute')
  return scopes
}

export function McpAccessContent({ connection, repositoryName, csrf, onClose, capabilities }: {
  connection: McpConnectionSummary
  repositoryName: string | null
  csrf: string
  onClose: () => void
  capabilities?: McpCapabilities
}) {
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
    try { await action(); setRefresh(value => value + 1) }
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
  return <>
  <Dialog labelledBy="mcp-access-title" className="mcp-profile-dialog" busy={busy} onClose={closeDialog}>
  <div className="mcp-profile">
    <header className="mcp-profile__intro mcp-profile-dialog__heading"><p className="page-eyebrow">{connection.label}</p>
      <h2 id="mcp-access-title" ref={headingRef} tabIndex={-1}>{configured ? t('mcpSetup.manageView') : t('mcpSetup.setupView')}</h2>
      <button type="button" className="workspace-button mcp-profile-dialog__close" disabled={busy} onClick={closeDialog}>{t('mcpSetup.close')}</button>
      <p className="mcp-access__binding">{repositoryName ?? t('mcpConnections.repositoryUnavailable')} · {t('mcpApproval.branch')}: <strong>{connection.branch}</strong></p>
    </header>
    {error && <div role="alert" className="mcp-profile__error"><p>{error}</p><button type="button" className="workspace-button" disabled={busy} onClick={() => setRefresh(value => value + 1)}>{t('mcpApproval.retry')}</button></div>}
    {information && <div className="mcp-profile__information-notice"><span>{t('mcpProfile.informationOpen')}</span><button type="button" className="workspace-button" onClick={() => information.window.focus()}>{t('mcpProfile.viewInformation')}</button></div>}
    {inlineInformation && <section className="mcp-profile__inline-info" aria-label={t('mcpProfile.information')}>
      <div className="mcp-profile__information-notice" role="status">
        <span>{t('mcpProfile.windowBlockedFallback')}</span>
      </div>
      <McpInformationPanel values={values} pending={informationPending} onDismiss={dismissInformation} />
    </section>}
    {!setup && !error && <p role="status">{t('mcpSetup.loading')}</p>}
    {setup && <>
      {!oauth && !token && <p className="workspace-github__notice workspace-github__notice--warning">{t('mcpConnections.activeUnavailable')}</p>}
      {!configured && (oauth || token) && connection.status === 'active' ? <form onSubmit={create} className="mcp-profile__content">
        <fieldset disabled={busy || !csrf || credentialVisible}>
          <label>{t('mcpProfile.authentication')}<select value={mode} onChange={event => setPreferredAuth(event.target.value as typeof preferredAuth)}>
            {oauth && <option value="oauth">{t('mcpProfile.authOptionOAuth')}</option>}
            {token && <option value="token">{t('mcpProfile.authOptionToken')}</option>}
          </select>
          {oauth && token && <small>{t('mcpProfile.authModeGuide')}</small>}
          </label>
          {mode === 'oauth' ? <div className="mcp-profile__oauth">
            <p>{t('mcpProfile.oauthHelp')}</p>
            <div><button type="button" className="workspace-button" onClick={() => showInformation({ endpoint: setup.endpoint })}>{t('mcpProfile.viewInformation')}</button></div>
            <label>{t('mcpSetup.callback')}<input type="url" value={callback} required maxLength={2048} onChange={event => setCallback(event.target.value)} placeholder="https://…" /><small>{t('mcpSetup.callbackHelp')}</small></label>
            <label>{t('mcpSetup.type')}<select aria-label={t('mcpSetup.type')} value={clientType} onChange={event => setClientType(event.target.value as typeof clientType)}><option value="cloud">{t('mcpSetup.cloud')}</option><option value="public">{t('mcpSetup.public')}</option></select></label>
          </div> : <div className="mcp-profile__oauth">
            <p>{t('mcpProfile.bearerHelp')}</p>
            <div><button type="button" className="workspace-button" onClick={() => showInformation({ endpoint: setup.endpoint })}>{t('mcpProfile.viewInformation')}</button></div>
          </div>}
          <label>{t('mcpSetup.permission')}<select value={access} onChange={event => setAccess(event.target.value as typeof access)}><option value="read">{t('mcpSetup.read')}</option>{reviewedWrite && <option value="reviewed_write">{t('mcpSetup.write')}</option>}</select></label>
          {mode === 'token' && <label>{t('mcpSetup.days')}<select value={days} onChange={event => setDays(Number(event.target.value))}><option value={7}>{t('mcpSetup.days7')}</option><option value={30}>{t('mcpSetup.days30')}</option><option value={90}>{t('mcpSetup.days90')}</option></select></label>}
          {access === 'reviewed_write' && <small>{t('mcpSetup.intro')}</small>}
          <div className="mcp-profile__actions"><button className="workspace-button workspace-button--primary" type="submit">{busy ? t('auth.pleaseWait') : mode === 'oauth' ? t('mcpSetup.generate') : t('mcpProfile.issue')}</button></div>
        </fieldset>
      </form> : <div className="mcp-profile__content">
        <div className="mcp-profile__activity"><span>{t('mcpSetup.lastUsed')}</span><strong>{setup.last_used_at ? new Date(setup.last_used_at).toLocaleString() : t('mcpSetup.neverUsed')}</strong></div>
      {setup.clients.length > 0 && <section className="mcp-profile__section"><h3>{t('mcpSetup.clients')}</h3>
        {setup.clients.map(client => <article className="mcp-access__row" key={client.client_id}>
          <div className="mcp-profile__record-main">
            <div className="mcp-profile__record-heading"><strong>{client.name}</strong><span className="mcp-management__status">{t(`mcpSetup.${client.status}`)}</span></div>
            <p>{client.scopes.includes('ledger:propose') ? t('mcpSetup.write') : t('mcpSetup.read')}</p>
          </div>
          <div className="mcp-access__actions">
            <button type="button" className="workspace-button" disabled={busy || credentialVisible} onClick={() => showInformation({ endpoint: setup.endpoint, clientId: client.client_id, callback: client.redirect_uris[0], publicClient: client.auth_method === 'none' })}>{t('mcpSetup.details')}</button>
            {client.status !== 'revoked' && connection.status === 'active' && <>
              {oauth && client.auth_method !== 'none' && <button type="button" className="workspace-button" disabled={busy || credentialVisible} onClick={() => setConfirm({ kind: 'rotate', id: client.client_id })}>{t('mcpSetup.rotate')}</button>}
              <button type="button" className="workspace-button workspace-button--danger" disabled={busy || credentialVisible} onClick={() => setConfirm({ kind: 'revoke', id: client.client_id })}>{t('mcpSetup.revoke')}</button>
            </>}
          </div>
          {confirmation('rotate', client.client_id)}{confirmation('revoke', client.client_id)}
        </article>)}
      </section>}
      {setup.tokens.length > 0 && <section className="mcp-profile__section"><h3>{t('mcpSetup.tokens')}</h3>
        {setup.tokens.map(item => <article className="mcp-access__row" key={item.id}>
          <div className="mcp-profile__record-main">
            <div className="mcp-profile__record-heading"><code>{item.token_prefix}…</code><span className="mcp-management__status">{t(`mcpSetup.${item.status}`)}</span></div>
            <p>{item.scopes.includes('ledger:propose') ? t('mcpSetup.write') : t('mcpSetup.read')}</p>
            <small>{t('mcpApproval.expires')}: {new Date(item.expires_at).toLocaleString()}</small>
          </div>
          {item.status === 'active' && <div className="mcp-access__actions"><button className="workspace-button workspace-button--danger" type="button" disabled={busy || credentialVisible} onClick={() => setConfirm({ kind: 'token', id: item.id })}>{t('mcpSetup.revoke')}</button></div>}
          {confirmation('token', item.id)}
        </article>)}
      </section>}

        <p className="mcp-profile__footer">{t('mcpProfile.reconfigure')}</p>
      </div>}
      {documentationUrl && <a href={documentationUrl} target="_blank" rel="noopener noreferrer">{t('mcpSetup.guide')}</a>}
    </>}
  </div>
  </Dialog>
  {information && <McpInformationWindow target={information} values={values} pending={informationPending} onDismiss={dismissTarget} />}
  </>
}
