import { BookOpen, CircleHelp, Clock3, Eye, FilePlus2, Monitor, UserRound } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Login } from './Login'
import { Brand } from './Brand'
import { useSession } from '../lib/auth-client'
import { getLandingUrl, useAppOrigins } from '../lib/host'
import { t } from '../i18n'
import { oauthRedirectTarget } from '../lib/oauth-redirect'
import { getMcpConsentContext } from '../api/mcp'

const API_BASE = import.meta.env.VITE_API_BASE ?? '/api'
type Consent = Awaited<ReturnType<typeof getMcpConsentContext>>

export function McpConsentPage() {
  const { data: session, isPending } = useSession()
  const query = window.location.search.slice(1)
  if (isPending) return <div className="app-loading">{t('app.loading')}</div>
  if (!session) return <Login oauthQuery={query} onLogin={() => window.location.reload()} />
  return <ConsentForm key={session.user.id} query={query} />
}

// The server verifies the signed request and exact registered callback first.
// Only display its host. The server still owns the redirect after a decision.
function callbackHost(query: string) {
  const callbacks = new URLSearchParams(query).getAll('redirect_uri')
  if (callbacks.length !== 1) return
  try {
    const url = new URL(callbacks[0])
    if (!url.username && !url.password && (url.protocol === 'https:' || url.protocol === 'http:')) return url.host
  } catch { return }
}

export function ConsentDetails({ context, query }: { context: Consent; query: string }) {
  const { scopes, client_name: clientName, connection_name: connectionName } = context
  const host = callbackHost(query)
  const identity = scopes.filter(scope => ['openid', 'profile', 'email'].includes(scope))
  return <>
    <div className="mcp-consent__client">
      <Monitor size={24} aria-hidden="true" />
      <div>
        <strong><bdi>{clientName || t('mcpConsent.clientFallback')}</bdi></strong>
        {host && <small><bdi>{host}</bdi></small>}
      </div>
    </div>
    <div className="settings-row">
      <BookOpen size={18} aria-hidden="true" />
      <div>
        <strong>{t('mcpSetup.consentTarget')}{connectionName && <> · <bdi>{connectionName}</bdi></>}</strong>
        <small><bdi>{context.repository_name}</bdi> / <bdi>{context.branch}</bdi></small>
      </div>
    </div>
    {identity.length > 0 && <div className="settings-row">
      <UserRound size={18} aria-hidden="true" />
      <div><strong>{t('mcpSetup.identity')}</strong><small>{identity.join(' · ')}</small></div>
    </div>}
    {scopes.includes('ledger:read') && <div className="settings-row">
      <Eye size={18} aria-hidden="true" />
      <div><strong>{t('mcpConsent.read')}</strong><small>{t('mcpConsent.readDetail')}</small></div>
    </div>}
    {scopes.includes('ledger:propose') && <div className="settings-row">
      <FilePlus2 size={18} aria-hidden="true" />
      <div><strong>{t('mcpConsent.propose')}</strong><small>{t('mcpSetup.approve')}</small></div>
    </div>}
    {scopes.includes('offline_access') && <div className="settings-row">
      <Clock3 size={18} aria-hidden="true" />
      <div><strong>{t('mcpConsent.offline')}</strong><small>{t('mcpSetup.offline')}</small></div>
    </div>}
    {!scopes.length && <p>{t('mcpConsent.noScopes')}</p>}
  </>
}

function ConsentForm({ query }: { query: string }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [context, setContext] = useState<Consent | null>(null)
  const origins = useAppOrigins()
  const guide = getLandingUrl(window.location.origin, '/guide#mcp', origins)
  useEffect(() => {
    setContext(null); setError(null)
    let active = true
    void getMcpConsentContext(query).then(value => { if (active) setContext(value) })
      .catch(() => { if (active) setError(t('mcpSetup.consentInvalid')) })
    return () => { active = false }
  }, [query])

  const decide = async (accept: boolean) => {
    if (busy || !context) return
    setBusy(true); setError(null)
    try {
      const response = await fetch(`${API_BASE}/auth/oauth2/consent`, {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accept, oauth_query: query }),
      })
      const body = await response.json().catch(() => null) as { redirect_uri?: string; url?: string } | null
      const redirect = body?.redirect_uri ?? body?.url
      if (!response.ok || !redirect) throw new Error('Invalid authorization response')
      window.location.assign(oauthRedirectTarget(redirect, window.location.origin))
    } catch {
      setError(t('mcpConsent.error'))
      setBusy(false)
    }
  }

  return <div className="mcp-consent">
    <header className="page-header">
      <Brand href="/" />
      {guide && <a className="model-link model-link--quiet" href={guide} target="_blank" rel="noopener noreferrer">
        <CircleHelp size={16} aria-hidden="true" />{t('setup.help')}
      </a>}
    </header>
    <main className="mcp-consent__main" aria-labelledby="mcp-consent-heading" aria-busy={busy}>
      <h1 id="mcp-consent-heading">{context
        ? t('mcpConsent.body', { client: context.client_name || t('mcpConsent.clientFallback') })
        : t('mcpConsent.title')}</h1>
      {context && <ConsentDetails context={context} query={query} />}
      {!context && !error && <p role="status">{t('mcpSetup.loading')}</p>}
      {error && <p className="mcp-management__message--error" role="alert">{error}</p>}
      {context && <div className="mcp-profile__actions">
        <button className="model-link model-link--quiet" type="button" disabled={busy} onClick={() => void decide(false)}>{t('mcpConsent.deny')}</button>
        <button className="workspace-button workspace-button--primary" type="button" disabled={busy} onClick={() => void decide(true)}>
          {busy ? t('auth.pleaseWait') : t('mcpConsent.allow')}
        </button>
      </div>}
    </main>
    {guide && <footer className="setup-footer">
      <a href={getLandingUrl(window.location.origin, '/privacy', origins)} target="_blank" rel="noopener noreferrer">{t('setup.privacy')}</a>
      <a href={getLandingUrl(window.location.origin, '/security', origins)} target="_blank" rel="noopener noreferrer">{t('setup.security')}</a>
      <a href={guide} target="_blank" rel="noopener noreferrer">{t('setup.documentation')}</a>
    </footer>}
  </div>
}
