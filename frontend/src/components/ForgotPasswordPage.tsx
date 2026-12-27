import { useState } from 'react'
import { requestPasswordReset } from '../api/auth'
import { t } from '../i18n'
import { AccountLayout } from './AccountLayout'

export function ForgotPasswordPage() {
  const [email, setEmail] = useState('')
  const [sent, setSent] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (submitting || sent) return
    setError(null)
    setSubmitting(true)
    try {
      await requestPasswordReset(email, `${window.location.origin}/reset-password`)
      setSent(true)
    } catch {
      setError(t('forgotPassword.error'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <AccountLayout title={t('forgotPassword.title')} description={t('forgotPassword.body')} busy={submitting}>
      <form className="login-page__form" onSubmit={handleSubmit} aria-busy={submitting}>
        <div className="login-page__field">
          <label htmlFor="forgot-email">{t('forgotPassword.email')}</label>
          <input id="forgot-email" className="login-page__input" type="email" autoComplete="email" value={email}
            onChange={(event) => setEmail(event.target.value)} required autoFocus disabled={submitting || sent} />
        </div>
        {sent && <p className="login-page__status" role="status">{t('forgotPassword.sent')}</p>}
        {error && <div className="login-page__error" role="alert">{error}</div>}
        <button className="login-page__submit" type="submit" disabled={submitting || sent}>
          {submitting ? t('forgotPassword.sending') : t('forgotPassword.send')}
        </button>
      </form>
      <div className="login-page__account-link"><a className="login-page__link" href="/">{t('forgotPassword.backToLogin')}</a></div>
    </AccountLayout>
  )
}
