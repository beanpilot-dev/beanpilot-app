import { useState } from 'react'
import { ApiResponseError } from '../api/http'
import type { InviteRequest } from '../api/contracts/auth'
import { submitInviteRequest } from '../api/auth'
import { t } from '../i18n'
import { getAppOrigin, getLandingUrl, useAppOrigins } from '../lib/host'

type GettingStarted = InviteRequest['getting_started']

const HELP_OPTIONS = [
  { value: 'record', label: 'invite.helpWith.record' },
  { value: 'ask', label: 'invite.helpWith.ask' },
  { value: 'migrate', label: 'invite.helpWith.migrate' },
  { value: 'import', label: 'invite.helpWith.import' },
  { value: 'setup', label: 'invite.helpWith.setup' },
  { value: 'other', label: 'invite.helpWith.other' },
] as const

export function InviteForm() {
  const origins = useAppOrigins()
  const termsUrl = getLandingUrl(window.location.origin, '/terms', origins)
  const privacyUrl = getLandingUrl(window.location.origin, '/privacy', origins)
  const [email, setEmail] = useState('')
  const [gettingStarted, setGettingStarted] = useState<GettingStarted | ''>('')
  const [helpWith, setHelpWith] = useState('')
  const [agreedTerms, setAgreedTerms] = useState(false)
  const [betaUpdates, setBetaUpdates] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [successEmail, setSuccessEmail] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [emailTaken, setEmailTaken] = useState(false)

  const validate = (): string | null => {
    if (!email.trim()) return t('invite.error.emailRequired')
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return t('invite.error.emailInvalid')
    if (!gettingStarted) return t('invite.error.gettingStartedRequired')
    if (!agreedTerms) return t('invite.error.termsRequired')
    return null
  }

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (submitting || !termsUrl || !privacyUrl) return
    setEmailTaken(false)
    const validationError = validate()
    if (validationError) {
      setError(validationError)
      return
    }

    setError(null)
    setSubmitting(true)
    try {
      await submitInviteRequest({
        email: email.trim(),
        getting_started: gettingStarted as GettingStarted,
        help_with: helpWith || undefined,
        agreed_terms: agreedTerms,
        beta_updates: betaUpdates,
      })
      setSuccessEmail(email.trim())
    } catch (err) {
      if (err instanceof ApiResponseError && (err.data as { code?: string } | null)?.code === 'email_taken') {
        setEmailTaken(true)
        setError(t('invite.error.emailTaken'))
      } else if (err instanceof ApiResponseError && err.status === 409) {
        setError(t('invite.error.duplicate'))
      } else {
        setError(t('invite.error.generic'))
      }
    } finally {
      setSubmitting(false)
    }
  }

  if (successEmail) {
    return (
      <section className="invite-section" id="request-invite">
        <div className="invite-form invite-form--success">
          <h2>{t('invite.success.title')}</h2>
          <p>{t('invite.success.body', { email: successEmail })}</p>
        </div>
      </section>
    )
  }

  if (!termsUrl || !privacyUrl) {
    return (
      <section className="invite-section" id="request-invite">
        <div className="invite-form">
          <h2>{t('invite.title')}</h2>
          <p role="status">{origins === undefined ? t('app.loading') : t('invite.termsUnavailable')}</p>
        </div>
      </section>
    )
  }

  return (
    <section className="invite-section" id="request-invite">
      <form className="invite-form" onSubmit={handleSubmit}>
        <h2>{t('invite.title')}</h2>
        <p>{t('invite.body')}</p>

        <label className="invite-form__field">
          <span>{t('invite.emailLabel')}</span>
          <input
            type="email"
            placeholder={t('invite.emailPlaceholder')}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            disabled={submitting}
            required
          />
        </label>

        <fieldset className="invite-form__field invite-form__fieldset">
          <legend>{t('invite.gettingStartedLabel')}</legend>
          <label>
            <input
              type="radio"
              name="getting_started"
              value="maintain_github"
              checked={gettingStarted === 'maintain_github'}
              onChange={() => setGettingStarted('maintain_github')}
              disabled={submitting}
              required
            />
            <span>{t('invite.gettingStarted.maintainGithub')}</span>
          </label>
          <label>
            <input
              type="radio"
              name="getting_started"
              value="local_or_other"
              checked={gettingStarted === 'local_or_other'}
              onChange={() => setGettingStarted('local_or_other')}
              disabled={submitting}
            />
            <span>{t('invite.gettingStarted.localOrOther')}</span>
          </label>
          <label>
            <input
              type="radio"
              name="getting_started"
              value="new_to_beancount"
              checked={gettingStarted === 'new_to_beancount'}
              onChange={() => setGettingStarted('new_to_beancount')}
              disabled={submitting}
            />
            <span>{t('invite.gettingStarted.newToBeancount')}</span>
          </label>
        </fieldset>

        <label className="invite-form__field">
          <span>{t('invite.helpWithLabel')} <em>{t('invite.helpWith.optional')}</em></span>
          <select value={helpWith} onChange={(event) => setHelpWith(event.target.value)} disabled={submitting}>
            <option value="">{t('invite.helpWith.optional')}</option>
            {HELP_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>{t(option.label)}</option>
            ))}
          </select>
        </label>

        <p>
          <a href={termsUrl} target="_blank" rel="noopener noreferrer">{t('invite.terms')}</a>
          {' · '}
          <a href={privacyUrl} target="_blank" rel="noopener noreferrer">{t('invite.privacyNotice')}</a>
        </p>
        <label className="invite-form__check">
          <input
            type="checkbox"
            checked={agreedTerms}
            onChange={(event) => setAgreedTerms(event.target.checked)}
            disabled={submitting}
            required
          />
          <span>{t('invite.agreeTerms')}</span>
        </label>
        <label className="invite-form__check">
          <input
            type="checkbox"
            checked={betaUpdates}
            onChange={(event) => setBetaUpdates(event.target.checked)}
            disabled={submitting}
          />
          <span>{t('invite.betaUpdates')}</span>
        </label>

        {error && <div className="invite-form__error" role="alert">
          {error}
          {emailTaken && <> <a href={`${getAppOrigin(origins)}/`} rel="noreferrer">{t('activation.goToLogin')}</a></>}
        </div>}
        <button className="invite-form__submit" type="submit" disabled={submitting}>
          {submitting ? t('invite.submitting') : t('invite.submit')}
        </button>
      </form>
    </section>
  )
}
