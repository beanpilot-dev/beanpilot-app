import { useEffect, useMemo, useState } from 'react'
import { activateRegister, verifyActivationToken } from '../api/auth'
import { ApiResponseError } from '../api/http'
import { t } from '../i18n'
import { getAppOrigin, getInviteRequestUrl, useAppOrigins } from '../lib/host'
import { ArrowRight } from 'lucide-react'
import { AccountLayout } from './AccountLayout'
import { AccountPasswordField } from './AccountPasswordField'

type VerificationState =
  | { status: 'loading' }
  | { status: 'invalid'; reason: string }
  | { status: 'registered'; email: string }
  | { status: 'created' }
  | { status: 'error' }
  | { status: 'valid'; email: string }

export function ActivationPage() {
  const origins = useAppOrigins()
  const inviteUrl = getInviteRequestUrl(window.location.origin, origins)
  const appOrigin = getAppOrigin(origins)
  const token = useMemo(() => new URLSearchParams(window.location.search).get('token') ?? '', [])
  const [state, setState] = useState<VerificationState>(() =>
    token ? { status: 'loading' } : { status: 'invalid', reason: 'not_found' })
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [verificationAttempt, setVerificationAttempt] = useState(0)

  useEffect(() => {
    if (!token) return
    let active = true
    setState({ status: 'loading' })
    verifyActivationToken(token)
      .then((result) => {
        if (!active) return
        if (!result.valid || !result.email) {
          setState({ status: 'invalid', reason: result.reason ?? 'not_found' })
        } else if (result.registered) {
          setState({ status: 'registered', email: result.email })
        } else {
          setState({ status: 'valid', email: result.email })
        }
      })
      .catch(() => {
        if (active) setState({ status: 'error' })
      })
    return () => { active = false }
  }, [token, verificationAttempt])

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (state.status !== 'valid' || submitting) return
    setError(null)
    setSubmitting(true)
    try {
      await activateRegister(token, name, password, navigator.language)
      window.location.assign(appOrigin + '/')
    } catch (err) {
      const code = err instanceof ApiResponseError ? (err.data as { code?: string } | null)?.code : undefined
      if (code === 'auto_login_failed') {
        setPassword('')
        setState({ status: 'created' })
      } else if (code === 'email_taken') {
        setPassword('')
        setState({ status: 'registered', email: state.email })
      } else if (code === 'used' || code === 'expired' || code === 'not_found') {
        setPassword('')
        setState({ status: 'invalid', reason: code })
      } else if (code === 'password_too_short') {
        setError(t('resetPassword.tooShort'))
      } else {
        setError(t('activation.error'))
      }
    } finally {
      setSubmitting(false)
    }
  }

  const loginLink = <a className="login-page__link" href={`${appOrigin}/`} rel="noreferrer">{t('activation.goToLogin')}</a>

  if (state.status === 'error') {
    return <AccountLayout title={<span role="alert">{t('activation.verifyError')}</span>}>
      <div className="login-page__form">
        <button className="login-page__submit" type="button" onClick={() => setVerificationAttempt((value) => value + 1)}>{t('activation.retry')}</button>
      </div>
      <div className="login-page__account-link">{loginLink}</div>
    </AccountLayout>
  }

  if (state.status === 'created') {
    return <AccountLayout title={t('activation.createdTitle')} description={<span role="status">{t('activation.autoLoginFailed')}</span>}>
      <div className="login-page__account-link">{loginLink}</div>
    </AccountLayout>
  }

  if (state.status === 'loading') {
    return <AccountLayout title={t('activation.createTitle')} busy description={<span role="status">{t('activation.verifying')}</span>} />
  }

  if (state.status === 'invalid') {
    return <AccountLayout title={invalidTitle(state.reason)} description={state.reason === 'used' ? t('activation.usedBody') : t('activation.invalid')}>
      <div className="login-page__account-link login-page__links">
        {loginLink}
        {state.reason !== 'used' && inviteUrl && <a className="login-page__link" href={inviteUrl} rel="noreferrer">{t('activation.requestNew')}</a>}
      </div>
    </AccountLayout>
  }

  if (state.status === 'registered') {
    return <AccountLayout title={t('activation.emailTaken')} description={state.email}>
      <div className="login-page__account-link">{loginLink}</div>
    </AccountLayout>
  }

  return (
    <AccountLayout title={t('activation.createTitle')} description={t('activation.createBody')} busy={submitting}>
      <form className="login-page__form" onSubmit={handleSubmit} aria-busy={submitting}>
        <div className="login-page__field">
          <label htmlFor="activation-email">{t('auth.email')}</label>
          <input id="activation-email" className="login-page__input" type="email" autoComplete="email" value={state.email} readOnly aria-describedby="activation-email-hint" />
          <small id="activation-email-hint" className="login-page__hint">{t('activation.invitedEmail')}</small>
        </div>
        <div className="login-page__field">
          <label htmlFor="activation-name">{t('activation.name')}</label>
          <input id="activation-name" className="login-page__input" type="text" autoComplete="name" value={name}
            onChange={(event) => setName(event.target.value)} required autoFocus disabled={submitting} />
        </div>
        <AccountPasswordField id="activation-password" label={t('activation.password')} autoComplete="new-password" value={password}
          onChange={(event) => setPassword(event.target.value)} required minLength={8} disabled={submitting} />
        {error && <div className="login-page__error" role="alert">{error}</div>}
        <button className="login-page__submit" type="submit" disabled={submitting}>
          {submitting ? t('activation.creating') : t('activation.createAccount')}
          {!submitting && <ArrowRight size={17} aria-hidden="true" />}
        </button>
      </form>
      <div className="login-page__account-link">{loginLink}</div>
    </AccountLayout>
  )
}

function invalidTitle(reason: string): string {
  if (reason === 'expired') return t('activation.expired')
  if (reason === 'used') return t('activation.used')
  return t('activation.invalid')
}
