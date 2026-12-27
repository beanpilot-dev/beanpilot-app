import { useEffect, useState } from 'react'
import { ArrowRight } from 'lucide-react'
import { getRegistrationStatus, updateUserLocale } from '../api/auth'
import { signIn, signUp } from '../lib/auth-client'
import { t } from '../i18n'
import { getInviteRequestUrl, useAppOrigins } from '../lib/host'
import { oauthRedirectTarget } from '../lib/oauth-redirect'
import { AccountLayout } from './AccountLayout'
import { AccountPasswordField } from './AccountPasswordField'

interface Props {
  onLogin: () => void
  oauthQuery?: string
  standalone?: boolean
}

export function Login({ onLogin, oauthQuery, standalone = false }: Props) {
  const origins = useAppOrigins(!standalone)
  const inviteUrl = getInviteRequestUrl(window.location.origin, origins)
  const [selectedMode, setMode] = useState<'login' | 'signup'>('login')
  const mode = standalone ? 'login' : selectedMode
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [openRegistration, setOpenRegistration] = useState(false)

  useEffect(() => {
    if (standalone) return
    let active = true
    getRegistrationStatus()
      .then((status) => {
        if (!active) return
        setOpenRegistration(status.openRegistration)
        if (!status.openRegistration) setMode('login')
      })
      .catch(() => {
        if (!active) return
        setOpenRegistration(false)
        setMode('login')
      })
    return () => { active = false }
  }, [standalone])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (loading || (mode === 'signup' && !openRegistration)) return
    setError(null)
    setLoading(true)

    try {
      if (oauthQuery) {
        const base = import.meta.env.VITE_API_BASE ?? '/api'
        const response = await fetch(`${base}/auth/${mode === 'signup' ? 'sign-up' : 'sign-in'}/email`, {
          method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password, ...(mode === 'signup' ? { name } : {}), oauth_query: oauthQuery }),
        })
        const result = await response.json() as { url?: string; redirect_uri?: string }
        if (!response.ok) throw new Error(t('auth.failed'))
        const redirect = result.url ?? result.redirect_uri
        if (!redirect) throw new Error(t('mcpSetup.consentInvalid'))
        window.location.assign(oauthRedirectTarget(redirect, window.location.origin))
        return
      }
      if (mode === 'signup') {
        const result = await signUp.email({ name, email, password })
        if (result.error) throw new Error(result.error.message || t('auth.signUpFailed'))
        updateUserLocale(navigator.language).catch(() => {})
        onLogin()
      } else {
        const result = await signIn.email({ email, password })
        if (result.error) throw new Error(result.error.message || t('auth.signInFailed'))
        onLogin()
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('auth.failed'))
    } finally {
      setLoading(false)
    }
  }

  return (
    <AccountLayout standalone={standalone}
      title={standalone ? t('owner.signIn') : mode === 'login' ? t('auth.loginTitle') : t('auth.createAccount')}>
          <form className="login-page__form" onSubmit={handleSubmit} aria-busy={loading}>
            {mode === 'signup' && (
              <div className="login-page__field">
                <label htmlFor="login-name">{t('auth.name')}</label>
                <input
                  id="login-name"
                  className="login-page__input"
                  type="text"
                  autoComplete="name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                  disabled={loading}
                  autoFocus
                />
              </div>
            )}

            <div className="login-page__field">
              <label htmlFor="login-email">{t('auth.email')}</label>
              <input
                id="login-email"
                className="login-page__input"
                type="email"
                placeholder="you@example.com"
                autoComplete="username"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                disabled={loading}
                autoFocus={mode === 'login'}
              />
            </div>

            <AccountPasswordField key={mode} id="login-password" label={t('auth.password')}
              labelAccessory={!standalone && mode === 'login' ? <a className="login-page__link" href="/forgot-password" rel="noreferrer">{t('auth.forgotPassword')}</a> : undefined}
              placeholder={t('auth.passwordPlaceholder')} autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} disabled={loading} />

            {error && (
              <div className="login-page__error" role="alert">
                {error}
              </div>
            )}

            <button
              className="login-page__submit"
              type="submit"
              disabled={loading}
            >
              {loading ? t('auth.pleaseWait') : mode === 'login' ? t('auth.signIn') : t('auth.createAccount')}
              {!loading && <ArrowRight size={17} aria-hidden="true" />}
            </button>
          </form>

          {!standalone && (openRegistration || inviteUrl) && <div className="login-page__account-link">
            {mode === 'login' ? (
              <>
                {t('auth.noAccount')}{' '}
                {openRegistration ? (
                  <button
                    className="login-page__link"
                    type="button"
                    disabled={loading}
                    onClick={() => { setMode('signup'); setError(null) }}
                  >
                    {t('auth.signUp')}
                  </button>
                ) : (
                  <a className="login-page__link" href={inviteUrl} rel="noreferrer">{t('invite.title')}</a>
                )}
              </>
            ) : (
              <>
                {t('auth.hasAccount')}{' '}
                <button
                  className="login-page__link"
                  type="button"
                  disabled={loading}
                  onClick={() => { setMode('login'); setError(null) }}
                >
                  {t('auth.signIn')}
                </button>
              </>
            )}
          </div>}
    </AccountLayout>
  )
}
