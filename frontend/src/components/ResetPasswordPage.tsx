import { useMemo, useState } from 'react'
import { resetPassword } from '../api/auth'
import { t } from '../i18n'
import { AccountLayout } from './AccountLayout'
import { AccountPasswordField } from './AccountPasswordField'

export function ResetPasswordPage() {
  const token = useMemo(() => new URLSearchParams(window.location.search).get('token') ?? '', [])
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [success, setSuccess] = useState(false)
  const [error, setError] = useState<string | null>(token ? null : t('resetPassword.error'))
  const [submitting, setSubmitting] = useState(false)

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (submitting || success) return
    setError(null)
    if (newPassword.length < 8) {
      setError(t('resetPassword.tooShort'))
      return
    }
    if (newPassword !== confirmPassword) {
      setError(t('resetPassword.mismatch'))
      return
    }
    if (!token) {
      setError(t('resetPassword.error'))
      return
    }

    setSubmitting(true)
    try {
      await resetPassword(token, newPassword)
      setSuccess(true)
      setNewPassword('')
      setConfirmPassword('')
    } catch {
      setError(t('resetPassword.error'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <AccountLayout title={t('resetPassword.title')} description={success ? <span role="status">{t('resetPassword.success')}</span> : t('resetPassword.body')} busy={submitting}>
      {!success && <form className="login-page__form" onSubmit={handleSubmit} aria-busy={submitting}>
        <AccountPasswordField id="reset-password" label={t('resetPassword.newPassword')} autoComplete="new-password" value={newPassword}
          onChange={(event) => setNewPassword(event.target.value)} required minLength={8} autoFocus disabled={submitting || !token} />
        <AccountPasswordField id="reset-confirm-password" label={t('resetPassword.confirmPassword')} autoComplete="new-password" value={confirmPassword}
          onChange={(event) => setConfirmPassword(event.target.value)} required minLength={8} disabled={submitting || !token} />
        {error && <div className="login-page__error" role="alert">{error}</div>}
        <button className="login-page__submit" type="submit" disabled={submitting || !token}>
          {submitting ? t('resetPassword.submitting') : t('resetPassword.submit')}
        </button>
      </form>}
      <div className="login-page__account-link"><a className="login-page__link" href="/">{t('forgotPassword.backToLogin')}</a></div>
    </AccountLayout>
  )
}
