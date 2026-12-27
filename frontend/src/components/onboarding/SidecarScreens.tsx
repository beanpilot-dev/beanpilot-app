import { ShieldCheck } from 'lucide-react'
import type { OnboardingDiscoveryResult, OnboardingPreviewResult, OnboardingStatus, SidecarStatus } from '../../api/contracts/onboarding'
import { t } from '../../i18n'
import { CodeLine, MutationNote, PreviewBlock, ReadOnlyNote, StatusEyebrow, SummaryRow } from './SetupPrimitives'

export function SidecarMissingScreen({ entryPath, sidecar, busy, onPreview, onBack }: {
  entryPath: string
  sidecar: SidecarStatus | null
  busy: string | null
  onPreview: () => void
  onBack: () => void
}) {
  return (
    <div className="setup-content">
      <StatusEyebrow icon={<ShieldCheck size={16} />} text={t('setup.finishSetup')} />
      <h1>{t('setup.setUpSidecar')}</h1>
      <p>{t('setup.sidecarMissingBody')}</p>
      <ReadOnlyNote text={t('setup.ledgerCheckPassedNoChanges')} />
      <div className="setup-tonal">
        <strong>{t('setup.whatWillBeInstalled')}</strong>
        <span>{t('setup.sidecarInstallBody')}</span>
      </div>
      <div className="setup-summary">
        <SummaryRow label={t('setup.entryFile')} value={entryPath || 'data/main.beancount'} />
        <SummaryRow label={t('setup.includeLine')} value={sidecar?.include_line ?? 'include "agent_inc/main.beancount"'} />
        <SummaryRow label={t('setup.sidecar')} value={sidecar?.sidecar_write_dir ?? 'data/agent_inc'} />
        <SummaryRow label={t('setup.ledgerCheck')} value={t('status.passed')} />
      </div>
      <div className="setup-actions">
        <button className="setup-button setup-button--filled" type="button" onClick={onPreview} disabled={busy === 'install_sidecar'}>{t('setup.reviewPreview')}</button>
        <button className="setup-button setup-button--text" type="button" onClick={onBack}>{t('setup.back')}</button>
      </div>
    </div>
  )
}

export function SidecarReadyScreen({ discovery, setupStatus, selectedEntryPath, onFinish, onBack }: {
  discovery: OnboardingDiscoveryResult | null
  setupStatus: OnboardingStatus | null
  selectedEntryPath: string
  onFinish: () => void
  onBack: () => void
}) {
  return (
    <div className="setup-content">
      <StatusEyebrow icon={<ShieldCheck size={16} />} text={t('setup.finishSetup')} />
      <h1>{t('setup.sidecarReady')}</h1>
      <p>{t('setup.sidecarReadyBody')}</p>
      <CodeLine>{discovery?.sidecar?.sidecar_write_dir ?? setupStatus?.ledger_config.sidecar_write_dir ?? 'data/agent_inc'}</CodeLine>
      <div className="setup-summary">
        <SummaryRow label={t('setup.entryFile')} value={discovery?.selected_entry_path ?? selectedEntryPath} />
        <SummaryRow label={t('setup.sidecar')} value={discovery?.sidecar?.sidecar_write_dir ?? setupStatus?.ledger_config.sidecar_write_dir ?? 'data/agent_inc'} />
        <SummaryRow label={t('setup.ledgerCheck')} value={t('status.passed')} />
      </div>
      <div className="setup-actions">
        <button className="setup-button setup-button--filled" type="button" onClick={onFinish}>{t('setup.finishSetup')}</button>
        <button className="setup-button setup-button--text" type="button" onClick={onBack}>{t('setup.back')}</button>
      </div>
    </div>
  )
}

export function SidecarPreviewScreen({ preview, sidecar, selectedEntryPath, onInstall, onBack }: {
  preview: OnboardingPreviewResult | null
  sidecar: SidecarStatus | null
  selectedEntryPath: string
  onInstall: () => void
  onBack: () => void
}) {
  return (
    <div className="setup-content">
      <StatusEyebrow icon={<ShieldCheck size={16} />} text={t('setup.preview')} />
      <h1>{t('setup.installSidecar')}</h1>
      <p>{t('setup.installSidecarBody')}</p>
      <PreviewBlock
        title={t('setup.setupPreview')}
        rows={[
          [t('setup.addLineTo'), preview?.entry_path ?? selectedEntryPath],
          [t('setup.includeLine'), preview?.include_line ?? sidecar?.include_line ?? 'include "agent_inc/main.beancount"'],
          [t('setup.writeOnlyUnder'), preview?.sidecar_write_dir ?? sidecar?.sidecar_write_dir ?? 'data/agent_inc'],
        ]}
      />
      <MutationNote />
      <div className="setup-actions">
        <button className="setup-button setup-button--filled" type="button" onClick={onInstall}>{t('setup.installSidecar')}</button>
        <button className="setup-button setup-button--text" type="button" onClick={onBack}>{t('setup.back')}</button>
      </div>
    </div>
  )
}
