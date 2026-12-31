import { Check, ChevronDown, CircleAlert, CircleCheck, FileText } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { OnboardingCandidate } from '../../api/contracts/onboarding'
import { t } from '../../i18n'

export type StepKey = 'connect' | 'entry' | 'check'

const STEPS: Array<{ key: StepKey; label: string }> = [
  { key: 'connect', label: t('access.stepConnect') },
  { key: 'entry', label: t('access.stepEntry') },
  { key: 'check', label: t('access.stepResult') },
]

export function Stepper({ active }: { active: StepKey }) {
  const activeIndex = STEPS.findIndex((step) => step.key === active)
  return (
    <ol className="setup-stepper" aria-label={t('setup.progressLabel')}>
      {STEPS.map((step, index) => {
        const completed = index < activeIndex
        const current = step.key === active
        return (
          <li key={step.key} aria-current={current ? 'step' : undefined} className={`setup-stepper__item ${completed ? 'setup-stepper__item--done' : ''} ${current ? 'setup-stepper__item--active' : ''}`}>
            <span className="setup-stepper__dot" aria-hidden="true">{completed ? <Check size={14} /> : index + 1}</span>
            <span>{step.label}</span>
          </li>
        )
      })}
    </ol>
  )
}

export function FileOption({ candidate, selected, recommended, onSelect }: {
  candidate: OnboardingCandidate
  selected: boolean
  recommended?: boolean
  onSelect?: () => void
}) {
  return (
    <label className={`setup-radio-card ${selected ? 'setup-radio-card--selected' : ''}`}>
      <input type="radio" name="entryFile" checked={selected} onChange={onSelect} readOnly={!onSelect} />
      <FileText size={17} aria-hidden="true"/>
      <code>{candidate.path}</code>
      {recommended && <span className="visually-hidden">{t('setup.recommended')}</span>}
      {candidate.validation?.status === 'valid'
        ? <span className="is-valid" title={candidateReason(candidate)}><CircleCheck size={16} aria-hidden="true"/>
            <span className="visually-hidden">{candidateReason(candidate)}</span></span>
        : <small className="is-warning"><CircleAlert size={16} aria-hidden="true"/>{candidateReason(candidate)}</small>}
    </label>
  )
}

export function Notice({ children, tone }: { children: React.ReactNode; tone: 'neutral' | 'warn' | 'success' }) {
  return <div className={`setup-notice setup-notice--${tone}`}>{children}</div>
}

export function ActivityPanel({ events }: { events: Array<{ code: string; severity?: string }> }) {
  const [open, setOpen] = useState(false)
  if (events.length === 0) return null
  return (
    <div className="setup-activity">
      <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {t('setup.activity')}
        <ChevronDown size={16} />
      </button>
      {open && (
        <div className="setup-activity__body">
          {events.map((event, index) => (
            <div key={`${event.code}-${index}`} className="setup-activity__row">
              <span>{event.severity ?? t('setup.activitySeverityInfo')}</span>
              <strong>{event.code}</strong>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function candidateReason(candidate?: OnboardingCandidate): string {
  if (candidate?.validation?.status === 'balance_errors') return t('access.balance')
  if (candidate?.validation?.status === 'valid') return t('setup.beanCheckPassed')
  return t('setup.ledgerSignals')
}

export function useCallbackNotice(callbackParams?: URLSearchParams): { tone: 'neutral' | 'warn' | 'success'; text: string } | null {
  return useMemo(() => {
    const params = callbackParams ?? new URLSearchParams(window.location.search)
    const status = params.get('onboarding_status') ?? params.get('github_status')
    const reason = params.get('onboarding_reason') ?? params.get('github_reason')
    const requestId = params.get('request_id')
    if (!status) return null
    if (status === 'setting_up') {
      return null
    }
    return { tone: 'warn', text: githubOnboardingFailureText(reason, requestId) }
  }, [callbackParams])
}

export function githubOnboardingFailureText(reason: string | null, requestId: string | null): string {
  const message = githubOnboardingReasonText(reason)
  return requestId ? t('setup.githubErrorWithReference', { message, requestId }) : message
}

export function githubOnboardingReasonText(reason: string | null): string {
  switch (reason) {
    case 'callback_cookie_missing':
    case 'callback_cookie_invalid_or_host_mismatch':
      return t('setup.githubErrorCookie')
    case 'expired_onboarding_state':
    case 'onboarding_session_expired':
      return t('setup.githubErrorExpired')
    case 'failed_onboarding_state':
    case 'onboarding_retry_requested':
      return t('setup.githubErrorRetry')
    case 'replayed_onboarding_state':
      return t('setup.githubErrorReplayed')
    case 'missing_callback_parameters':
    case 'invalid_onboarding_state':
    case 'onboarding_state_owner_mismatch':
      return t('setup.githubErrorInvalidCallback')
    case 'github_oauth_exchange_failed':
    case 'missing_oauth_code':
      return t('setup.githubErrorOauth')
    case 'no_existing_installation':
      return t('setup.githubErrorNoInstallation')
    case 'github_repository_in_use':
      return t('setup.githubErrorRepoInUse')
    case 'multiple_existing_installations':
      return t('setup.githubErrorMultipleInstallations')
    case 'installation_suspended':
      return t('setup.githubErrorSuspended')
    case 'missing_contents_read_permission':
      return t('access.missingContents')
    case 'no_authorized_repositories':
      return t('setup.githubErrorNoRepos')
    case 'select_exactly_one_repository':
      return t('setup.githubErrorMultipleRepos')
    case 'github_user_cannot_access_installation':
      return t('setup.githubErrorUserAccess')
    case 'github_onboarding_invalid_status':
      return t('setup.githubErrorInvalidStatus')
    case 'github_app_install_url_is_not_configured':
    case 'github_app_install_url_not_configured':
      return t('setup.githubErrorInstallUrl')
    default:
      return t('setup.githubErrorGeneric')
  }
}
