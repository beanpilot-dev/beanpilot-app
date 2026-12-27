import { Check, CheckCircle2, ChevronDown, Loader2, LockKeyhole, ShieldCheck } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { GitHubIntegrationStatus } from '../../api/contracts/workspace'
import type { OnboardingCandidate, OnboardingConfirmResult, OnboardingDiscoveryResult, OnboardingPreviewResult, SetupAttempt } from '../../api/contracts/onboarding'
import { t } from '../../i18n'

export type StepKey = 'connect' | 'entry' | 'check' | 'setup'

const STEPS: Array<{ key: StepKey; label: string }> = [
  { key: 'connect', label: t('setup.connectRepository') },
  { key: 'entry', label: t('setup.chooseEntryFile') },
  { key: 'check', label: t('setup.runLedgerCheck') },
  { key: 'setup', label: t('setup.finishSetup') },
]

export function Stepper({ active }: { active: StepKey }) {
  const activeIndex = STEPS.findIndex((step) => step.key === active)
  return (
    <ol className="setup-stepper" aria-label={t('setup.progressLabel')}>
      {STEPS.map((step, index) => {
        const completed = index < activeIndex
        const current = step.key === active
        return (
          <li key={step.key} className={`setup-stepper__item ${completed ? 'setup-stepper__item--done' : ''} ${current ? 'setup-stepper__item--active' : ''}`}>
            <span className="setup-stepper__dot">{completed ? <Check size={14} /> : index + 1}</span>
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
      <span className="setup-radio-card__body">
        <span className="setup-radio-card__title">
          <strong>{candidate.path}</strong>
          {recommended && <em>{t('setup.recommended')}</em>}
        </span>
        <small>{candidateReason(candidate)}</small>
      </span>
    </label>
  )
}

export function PreviewBlock({ title, rows, code }: { title: string; rows: Array<[string, string]>; code?: string }) {
  return (
    <div className="setup-preview">
      <div className="setup-preview__head">
        <strong>{title}</strong>
        <span>{t('diff.noChangesYet')}</span>
      </div>
      <div className="setup-preview__rows">
        {rows.map(([label, value]) => <SummaryRow key={label} label={label} value={value} />)}
      </div>
      {code && <pre className="setup-code">{code}</pre>}
    </div>
  )
}

export function SummaryRow({ label, value }: { label: string; value?: string | null }) {
  return (
    <div className="setup-summary__row">
      <span>{label}</span>
      <strong>{value || t('setup.notSelected')}</strong>
    </div>
  )
}

export function StatusEyebrow({ icon, text }: { icon: React.ReactNode; text: string }) {
  return <div className="setup-eyebrow">{icon}<span>{text}</span></div>
}

export function Notice({ children, tone }: { children: React.ReactNode; tone: 'neutral' | 'warn' | 'success' }) {
  return <div className={`setup-notice setup-notice--${tone}`}>{children}</div>
}

export function ReadOnlyNote({ text = t('setup.readonlyDefault') }: { text?: string }) {
  return <div className="setup-readonly"><ShieldCheck size={17} /><span>{text}</span></div>
}

export function MutationNote() {
  return <div className="setup-readonly setup-readonly--mutation"><LockKeyhole size={17} /><span>{t('setup.mutationNote')}</span></div>
}

export function Checklist({ items }: { items: Array<[string, boolean]> }) {
  return (
    <div className="setup-checklist">
      {items.map(([label, active]) => (
        <div key={label} className="setup-checklist__item">
          {active ? <Loader2 className="spin" size={16} /> : <CheckCircle2 size={16} />}
          <span>{label}</span>
        </div>
      ))}
    </div>
  )
}

export function TechnicalDetails({ open, onToggle, rows }: {
  open: boolean
  onToggle: () => void
  rows: Array<[string, string]>
}) {
  return (
    <div className="setup-details">
      <button type="button" onClick={onToggle}>
        {t('setup.technicalDetails')}
        <ChevronDown size={16} />
      </button>
      {open && (
        <div className="setup-details__body">
          {rows.map(([label, value]) => <SummaryRow key={label} label={label} value={value} />)}
        </div>
      )}
    </div>
  )
}

export function ActivityPanel({ events }: { events: Array<{ code: string; severity?: string }> }) {
  const [open, setOpen] = useState(false)
  if (events.length === 0) return null
  return (
    <div className="setup-activity">
      <button type="button" onClick={() => setOpen((value) => !value)}>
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

export function CodeLine({ children }: { children: string }) {
  return <code className="setup-code-line">{children}</code>
}

export function candidateReason(candidate?: OnboardingCandidate): string {
  if (!candidate) return t('setup.entryHint')
  if (candidate.validation?.status === 'valid') return t('setup.beanCheckPassed')
  if (candidate.reason) return candidate.reason
  if (candidate.reasons?.length) return candidate.reasons.join(' · ')
  return t('setup.ledgerSignals')
}

export function canConnect(status: GitHubIntegrationStatus): boolean {
  return status === 'not_connected' || status === 'failed' || status === 'revoked' || status === 'suspended'
}

export function currentStep(
  gitStatus: GitHubIntegrationStatus | null,
  discovery: OnboardingDiscoveryResult | null,
  preview: OnboardingPreviewResult | null,
  confirmResult: OnboardingConfirmResult | null,
  attempt: SetupAttempt | null | undefined,
): StepKey {
  if (!gitStatus || canConnect(gitStatus) || gitStatus !== 'setting_up' && gitStatus !== 'ready') return 'connect'
  if (gitStatus === 'ready' || confirmResult?.status === 'success') return 'setup'
  if (confirmResult?.status === 'stale' || discovery?.stale) return attempt?.stage?.includes('sidecar') ? 'setup' : 'check'
  if (preview || discovery?.discovery_status === 'clean_repo' || attempt?.stage?.includes('sidecar')) return 'setup'
  if (discovery?.discovery_status === 'one_candidate' && discovery.sidecar?.status === 'configured') return 'check'
  if (discovery?.discovery_status === 'one_candidate' || discovery?.discovery_status === 'multiple_candidates' || discovery?.discovery_status === 'no_candidate') return 'entry'
  return 'entry'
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
    case 'multiple_existing_installations':
      return t('setup.githubErrorMultipleInstallations')
    case 'installation_suspended':
      return t('setup.githubErrorSuspended')
    case 'missing_contents_write_permission':
      return t('setup.githubErrorPermission')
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
