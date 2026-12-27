import { CircleAlert, CircleCheck, GitBranch, RefreshCw } from 'lucide-react'
import type { StandaloneWorkspace } from '../api/contracts/app'
import { t } from '../i18n'
import { AccountLayout } from './AccountLayout'
import './OwnerSetup.css'

export function OwnerInitialization() {
  return (
    <AccountLayout standalone title={t('owner.init')} description={t('owner.initHelp')}>
      <code className="owner-command">npm run owner:init</code>
      <button className="setup-button setup-button--filled" onClick={() => window.location.reload()}>{t('owner.refresh')}</button>
    </AccountLayout>
  )
}

type Check = StandaloneWorkspace | { status: 'failed' | 'denied' }

export function OwnerBinding({ check, checking, onRecheck }: {
  check: Check | null
  checking: boolean
  onRecheck: () => void
}) {
  return (
    <section className="workspace-overview__section" aria-labelledby="owner-title">
      <div className="workspace-overview__section-heading">
        <h2 id="owner-title">{t('owner.ledger')}</h2>
      </div>
      <article className="workspace-github" aria-live="polite" aria-busy={checking}>
        {!checking && check ? <LedgerStatus check={check} /> : <p role="status">{t('owner.checking')}</p>}
        <div className="workspace-github__actions">
          <button className="workspace-button" type="button" disabled={checking || check?.status === 'denied'} onClick={onRecheck}>
            <RefreshCw size={15} aria-hidden="true" />{t('owner.recheck')}
          </button>
        </div>
      </article>
    </section>
  )
}

export function LedgerStatus({ check }: { check: Check }) {
  const ready = check.status === 'ready'
  const Icon = ready ? CircleCheck : CircleAlert
  return (
    <div className="owner-result">
      <h3 className={ready ? 'owner-result--ready' : 'owner-result--attention'}>
        <Icon aria-hidden="true" size={24} />{t(`owner.${check.status}`)}
      </h3>
      <p>{t(`owner.${check.status}Help`)}</p>
      {check.status === 'binding_changed' && <code className="owner-command">npm run owner:rebind</code>}
      {'branch' in check && (
        <dl>
          <div>
            <dt>{t('owner.branch')}</dt>
            <dd><GitBranch size={16} aria-hidden="true" /><bdi>{check.branch}</bdi></dd>
          </div>
          {!ready && <div><dt>{t('owner.reference')}</dt><dd>{check.request_id}</dd></div>}
        </dl>
      )}
    </div>
  )
}
