import { useEffect, useState } from 'react'
import { Login } from './Login'
import { Brand } from './Brand'
import { useSession } from '../lib/auth-client'
import { t } from '../i18n'
import { oauthRedirectTarget } from '../lib/oauth-redirect'
import { getMcpConsentContext } from '../api/mcp'

const API_BASE = import.meta.env.VITE_API_BASE ?? '/api'

export function McpConsentPage() {
  const { data: session, isPending } = useSession()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const query = window.location.search.slice(1)
  const [context, setContext] = useState<{ client_name: string; connection_name: string; repository_name: string; branch: string; scopes: string[] } | null>(null)
  useEffect(() => {
    setContext(null); setError(null)
    if (!session?.user.id) return
    let active = true
    void getMcpConsentContext(query).then(value => { if (active) setContext(value) })
      .catch(() => { if (active) setError(t('mcpSetup.consentInvalid')) })
    return () => { active = false }
  }, [query, session?.user.id])
  const scopes = context?.scopes ?? []
  const clientName = context?.client_name ?? t('mcpConsent.clientFallback')

  if (isPending) return <div className="app-loading">{t('app.loading')}</div>
  if (!session) return <Login oauthQuery={query} onLogin={() => window.location.reload()} />

  const decide = async (accept: boolean) => {
    if (busy || !context) return
    setBusy(true); setError(null)
    try {
      const response = await fetch(`${API_BASE}/auth/oauth2/consent`, {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accept, oauth_query: query }),
      })
      const body = await response.json().catch(() => null) as { redirect_uri?: string; url?: string; error_description?: string } | null
      if (!response.ok || !(body?.redirect_uri ?? body?.url)) throw new Error(body?.error_description ?? t('mcpConsent.error'))
      window.location.assign(oauthRedirectTarget((body.redirect_uri ?? body.url)!, window.location.origin))
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : t('mcpConsent.error'))
      setBusy(false)
    }
  }

  return (
    <div className="mcp-consent">
      <header className="page-header"><Brand href="/" /></header>
      <main className="mcp-consent__main">
        <section className="mcp-approval-card" aria-labelledby="mcp-consent-heading" aria-busy={busy}>
          <p className="page-eyebrow">{t('mcpConsent.eyebrow')}</p>
          <h1 id="mcp-consent-heading">{t('mcpConsent.title')}</h1>
          <p className="mcp-approval-card__description">{t('mcpConsent.body', { client: clientName })}</p>
          {context && <p>{t('mcpSetup.consentTarget')}: <strong>{context.connection_name}</strong><br />{context.repository_name} · {context.branch}</p>}
          {!context && !error && <p role="status">{t('mcpSetup.loading')}</p>}
          <div className="mcp-approval-card__review">
            {scopes.some(scope => ['openid', 'profile', 'email'].includes(scope)) && <div>{t('mcpSetup.identity')}</div>}
            {scopes.includes('ledger:read') && <div>{t('mcpSetup.read')}</div>}
            {scopes.some(scope => ['ledger:propose', 'ledger:execute'].includes(scope)) && <div>{t('mcpSetup.approve')}</div>}
            {scopes.includes('offline_access') && <div>{t('mcpSetup.offline')}</div>}
          </div>
          <p>{t('mcpSetup.intro')}</p>
          {error && <div className="mcp-review__error" role="alert">{error}</div>}
          <div className="mcp-approval-card__actions">
            <button className="workspace-button workspace-button--primary" type="button" disabled={busy || !context} onClick={() => void decide(true)}>{busy ? t('auth.pleaseWait') : t('mcpConsent.allow')}</button>
            <button className="workspace-button" type="button" disabled={busy || !context} onClick={() => void decide(false)}>{t('mcpConsent.deny')}</button>
          </div>
        </section>
      </main>
    </div>
  )
}
