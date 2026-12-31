import { HelpCircle } from 'lucide-react'
import type { ReactNode } from 'react'
import { t } from '../i18n'
import { getLandingUrl, useAppOrigins } from '../lib/host'
import { Brand } from './Brand'

/** Hosted forms only expose website navigation when the instance has a valid site. */
export function SetupShell({ children, onSignOut, footer }: {
  children: ReactNode
  onSignOut?: () => void
  footer?: ReactNode
}) {
  const origins = useAppOrigins()
  const guide = getLandingUrl(window.location.origin, '/guide', origins)
  return <div className="setup-shell ledger-access">
    <header className="setup-topbar">
      <Brand />
      <div className="setup-topbar__actions">
        {guide && <a className="link quiet" href={guide} target="_blank" rel="noopener noreferrer" aria-label={t('setup.help')}>
          <HelpCircle size={16} aria-hidden="true"/>{t('setup.help')}</a>}
        {onSignOut && <button className="setup-text-btn" onClick={onSignOut}>{t('auth.signOut')}</button>}
      </div>
    </header>
    {children}
    {(guide || footer) && <footer className="setup-footer">
      {guide && <>
        <a href={getLandingUrl(window.location.origin, '/privacy', origins)} target="_blank" rel="noopener noreferrer">{t('setup.privacy')}</a>
        <a href={getLandingUrl(window.location.origin, '/security', origins)} target="_blank" rel="noopener noreferrer">{t('setup.security')}</a>
        <a href={guide} target="_blank" rel="noopener noreferrer">{t('setup.documentation')}</a>
      </>}
      {footer}
    </footer>}
  </div>
}
