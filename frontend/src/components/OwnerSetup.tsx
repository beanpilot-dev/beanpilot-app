import { Check, CircleAlert, CircleCheck, Copy, GitBranch } from 'lucide-react'
import { useState } from 'react'
import type { StandaloneWorkspace } from '../api/contracts/app'
import { t } from '../i18n'
import { Brand } from './Brand'
import './OwnerSetup.css'

export function OwnerInitialization() {
  const [copied, setCopied] = useState<boolean>()
  const command = 'npm run owner:init'
  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(command)
      setCopied(true)
    } catch { setCopied(false) }
  }
  return (
    <div className="setup-shell ledger-access">
      <header className="setup-topbar"><Brand /></header>
      <main className="setup-main owner-initialization">
        <h1>{t('owner.init')}</h1>
        <p>{t('owner.initHelp')}</p>
        <div className="owner-command">
          <code>{command}</code>
          <button type="button" className="icon-btn" onClick={() => void copyCommand()}
            aria-label={t('mcpSetup.copy')} title={t('mcpSetup.copy')}>
            {copied ? <Check size={17} aria-hidden="true"/> : <Copy size={17} aria-hidden="true"/>}
          </button>
        </div>
        {copied !== undefined && <span role="status" className={copied ? 'visually-hidden' : 'access-error'}>
          {copied ? t('mcpSetup.copied') : t('owner.copyFailed')}
        </span>}
        <div className="setup-actions">
          <button className="workspace-button workspace-button--primary" onClick={() => window.location.reload()}>{t('owner.refresh')}</button>
        </div>
      </main>
    </div>
  )
}

type Check = StandaloneWorkspace | { status: 'failed' | 'denied' }

export function OwnerBinding({ check, checking }: {
  check: Check | null
  checking: boolean
}) {
  return (
    <article className="workspace-github owner-binding" aria-live="polite" aria-busy={checking}>
      {checking ? <p role="status">{t('owner.checking')}</p>
        : !check || check.status === 'ready' ? <p role="alert">{t('access.refreshFailure')}</p>
        : <LedgerStatus check={check} />}
    </article>
  )
}

export function LedgerStatus({ check }: { check: Check }) {
  const ready = check.status === 'ready'
  const Icon = ready ? CircleCheck : CircleAlert
  return (
    <div className="owner-result">
      <h2 className={ready ? 'owner-result--ready' : 'owner-result--attention'}>
        <Icon aria-hidden="true" size={24} />{t(`owner.${check.status}`)}
      </h2>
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
