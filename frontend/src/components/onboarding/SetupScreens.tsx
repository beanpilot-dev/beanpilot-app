import { AlertCircle, CheckCircle2, Github, Loader2, LockKeyhole, RefreshCw, ShieldCheck } from 'lucide-react'
import type { GitHubIntegrationStatus } from '../../api/contracts/workspace'
import type { OnboardingConfirmResult, OnboardingPreviewResult, OnboardingStatus, SidecarStatus } from '../../api/contracts/onboarding'
import {
  Checklist,
  MutationNote,
  PreviewBlock,
  ReadOnlyNote,
  StatusEyebrow,
  SummaryRow,
  TechnicalDetails,
} from './SetupPrimitives'
import { t } from '../../i18n'

export function WelcomeSetupScreen({ onStart, onSignOut }: {
  onStart: () => void
  onSignOut: () => void
}) {
  return (
    <div className="setup-content setup-content--narrow">
      <h1>{t('setup.productTitle')}</h1>
      <p>{t('setup.welcomeBody')}</p>
      <p>{t('setup.welcomePrep')}</p>
      <div className="setup-tonal">
        <strong>{t('setup.explicitCommitTitle')}</strong>
        <span>{t('setup.explicitCommitBody')}</span>
      </div>
      <div className="setup-summary">
        <SummaryRow label={t('setup.workspaceRepository')} value={t('setup.repositorySummaryValue')} />
        <SummaryRow label={t('setup.entryFile')} value={t('setup.entryFileSummaryValue')} />
        <SummaryRow label={t('setup.ledgerCheck')} value={t('setup.ledgerCheckSummaryValue')} />
        <SummaryRow label={t('setup.sidecar')} value={t('setup.sidecarSummaryValue')} />
      </div>
      <div className="setup-actions">
        <button className="setup-button setup-button--filled" type="button" onClick={onStart}>{t('setup.startSetup')}</button>
        <button className="setup-button setup-button--text" type="button" onClick={onSignOut}>{t('auth.signOut')}</button>
      </div>
    </div>
  )
}

export function ConnectRepositoryScreen({ onConnect, onCancel }: {
  onConnect: () => void
  onCancel: () => void
}) {
  return (
    <div className="setup-content setup-content--narrow">
      <h1>{t('setup.connectRepositoryTitle')}</h1>
      <p>{t('setup.connectRepositoryBody')}</p>
      <div className="setup-tonal">
        <strong>{t('setup.githubRequiredTitle')}</strong>
        <span>{t('setup.githubRequiredBody')}</span>
      </div>
      <div className="setup-tonal">
        <strong>{t('setup.singleRepoGuideTitle')}</strong>
        <span>{t('setup.singleRepoGuideBody')}</span>
      </div>
      <div className="setup-trust">
        <ShieldCheck size={18} />
        <span>{t('setup.repositoryAccessScope')}</span>
      </div>
      <div className="setup-actions">
        <button className="setup-button setup-button--filled" type="button" onClick={onConnect}><Github size={18} />{t('setup.connectGithub')}</button>
        <button className="setup-button setup-button--text" type="button" onClick={onCancel}>{t('setup.cancelSetup')}</button>
      </div>
    </div>
  )
}

export function ConnectionPendingScreen({ status, onConnect, onCancel }: {
  status: GitHubIntegrationStatus
  onConnect: () => void
  onCancel: () => void
}) {
  const failed = status === 'failed' || status === 'revoked' || status === 'suspended'
  return (
    <div className="setup-content setup-content--narrow">
      <StatusEyebrow icon={failed ? <AlertCircle size={16} /> : <Loader2 className="spin" size={16} />} text={t('setup.workspaceRepository')} />
      <h1>{failed ? t('setup.repositoryAccessFailed') : t('setup.repositoryConnecting')}</h1>
      <p>{failed ? t('setup.repositoryAccessFailedBody') : t('setup.repositoryConnectingBody')}</p>
      <div className="setup-actions">
        <button className="setup-button setup-button--filled" type="button" onClick={onConnect}>{failed ? t('setup.reconnectGithub') : t('setup.connectGithub')}</button>
        <button className="setup-button setup-button--text" type="button" onClick={onCancel}>{t('setup.cancelSetup')}</button>
      </div>
    </div>
  )
}

export function MultipleRepositoryRecoveryScreen({ onReconnect, onSignOut }: {
  onReconnect: () => void
  onSignOut: () => void
}) {
  return (
    <div className="setup-content setup-content--narrow">
      <StatusEyebrow icon={<AlertCircle size={16} />} text={t('setup.workspaceRepository')} />
      <h1>{t('setup.multipleRepositoriesTitle')}</h1>
      <p>{t('setup.multipleRepositoriesBody')}</p>
      <div className="setup-tonal">
        <strong>{t('setup.multipleRepositoriesActionTitle')}</strong>
        <span>{t('setup.multipleRepositoriesActionBody')}</span>
      </div>
      <div className="setup-actions">
        <button className="setup-button setup-button--filled" type="button" onClick={onReconnect}>{t('setup.reconnectGithub')}</button>
        <button className="setup-button setup-button--text" type="button" onClick={onSignOut}>{t('auth.signOut')}</button>
      </div>
    </div>
  )
}

export function ScanningRepositoryScreen({ repositoryName, scanningCandidates }: {
  repositoryName: string
  scanningCandidates: boolean
}) {
  return (
    <div className="setup-content">
      <StatusEyebrow icon={<Loader2 className="spin" size={16} />} text={repositoryName} />
      <h1>{t('setup.scanningRepository')}</h1>
      <p>{t('setup.lookingForEntryFiles')}</p>
      <ReadOnlyNote />
      <div className="setup-progress"><span /></div>
      <Checklist
        items={[
          [t('setup.repositoryConnected'), true],
          [t('setup.readingFileStructure'), true],
          [t('setup.lookingForEntryFilesStep'), scanningCandidates],
          [t('setup.checkingCandidates'), false],
        ]}
      />
    </div>
  )
}

const COMMON_CURRENCIES = ['USD', 'CNY', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'CHF', 'HKD', 'SGD']

export function CleanRepositoryScreen({ ledgerTitle, operatingCurrency, onLedgerTitleChange, onOperatingCurrencyChange, onPreviewInitialize, onChooseAnotherRepository, busy }: {
  ledgerTitle: string
  operatingCurrency: string
  onLedgerTitleChange: (value: string) => void
  onOperatingCurrencyChange: (value: string) => void
  onPreviewInitialize: () => void
  onChooseAnotherRepository: () => void
  busy: string | null
}) {
  const normalizedTitle = ledgerTitle.trim() || 'Personal Ledger'
  const normalizedCurrency = operatingCurrency.trim().toUpperCase() || 'USD'
  const starterEntry = `option "title" "${escapeBeancountString(normalizedTitle)}"\noption "operating_currency" "${normalizedCurrency}"\n\ninclude "agent_inc/main.beancount"`
  return (
    <div className="setup-content">
      <StatusEyebrow icon={<LockKeyhole size={16} />} text={t('setup.finishSetup')} />
      <h1>{t('setup.noLedgerFound')}</h1>
      <p>{t('setup.noLedgerFoundBody')}</p>
      <div className="setup-summary">
        <label className="setup-field">
          <span>{t('setup.ledgerName')}</span>
          <input value={ledgerTitle} onChange={(event) => onLedgerTitleChange(event.target.value)} placeholder={t('setup.ledgerNamePlaceholder')} maxLength={80} />
          <small>{t('setup.ledgerNameHint')}</small>
        </label>
        <label className="setup-field">
          <span>{t('setup.operatingCurrency')}</span>
          <input
            value={operatingCurrency}
            onChange={(event) => onOperatingCurrencyChange(event.target.value.toUpperCase())}
            list="setup-operating-currencies"
            placeholder="USD"
            maxLength={12}
          />
          <datalist id="setup-operating-currencies">
            {COMMON_CURRENCIES.map((currency) => <option key={currency} value={currency} />)}
          </datalist>
          <small>{t('setup.operatingCurrencyHint')}</small>
        </label>
      </div>
      <PreviewBlock
        title={t('setup.setupPreview')}
        rows={[
          [t('setup.createEntryFile'), 'data/main.beancount'],
          [t('setup.starterLedgerTitle'), normalizedTitle],
          [t('setup.starterOperatingCurrency'), normalizedCurrency],
          [t('setup.createSidecar'), 'data/agent_inc/main.beancount'],
          [t('setup.addIncludeAfterConfirm'), 'include "agent_inc/main.beancount"'],
          [t('setup.writeOnlyUnder'), 'data/agent_inc'],
        ]}
        code={starterEntry}
      />
      <div className="setup-actions">
        <button className="setup-button setup-button--filled" type="button" onClick={onPreviewInitialize} disabled={busy === 'initialize_ledger' || !ledgerTitle.trim() || !operatingCurrency.trim()}>{t('setup.initializeLedger')}</button>
        <button className="setup-button setup-button--text" type="button" onClick={onChooseAnotherRepository} disabled={busy === 'choose-repository'}>{t('setup.chooseAnotherRepository')}</button>
      </div>
    </div>
  )
}

export function InitializePreviewScreen({ preview, onConfirm, onBack }: {
  preview: OnboardingPreviewResult | null
  onConfirm: () => void
  onBack: () => void
}) {
  const ledgerTitle = preview?.ledger_title ?? 'Personal Ledger'
  const operatingCurrency = preview?.operating_currency ?? 'USD'
  const starterEntry = `option "title" "${escapeBeancountString(ledgerTitle)}"\noption "operating_currency" "${operatingCurrency}"\n\n${preview?.include_line ?? 'include "agent_inc/main.beancount"'}`
  return (
    <div className="setup-content">
      <StatusEyebrow icon={<LockKeyhole size={16} />} text={t('setup.preview')} />
      <h1>{t('setup.initializeLedger')}</h1>
      <p>{t('setup.initializeLedgerBody')}</p>
      <PreviewBlock
        title={t('setup.setupPreview')}
        rows={[
          [t('setup.createEntryFile'), preview?.entry_path ?? 'data/main.beancount'],
          [t('setup.starterLedgerTitle'), ledgerTitle],
          [t('setup.starterOperatingCurrency'), operatingCurrency],
          [t('setup.createSidecar'), preview?.sidecar_main_path ?? 'data/agent_inc/main.beancount'],
          [t('setup.writeOnlyUnder'), preview?.sidecar_write_dir ?? 'data/agent_inc'],
        ]}
        code={starterEntry}
      />
      <MutationNote />
      <div className="setup-actions">
        <button className="setup-button setup-button--filled" type="button" onClick={onConfirm}>{t('setup.initializeLedger')}</button>
        <button className="setup-button setup-button--text" type="button" onClick={onBack}>{t('setup.back')}</button>
      </div>
    </div>
  )
}

function escapeBeancountString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

export function WorkspaceReadyScreen({ repositoryName, setupStatus, confirmResult, preview, selectedEntryPath, sidecar, onOpenChat }: {
  repositoryName: string
  setupStatus: OnboardingStatus | null
  confirmResult: OnboardingConfirmResult | null
  preview: OnboardingPreviewResult | null
  selectedEntryPath: string
  sidecar: SidecarStatus | null
  onOpenChat: () => void
}) {
  const config = setupStatus?.ledger_config
  return (
    <div className="setup-content">
      <StatusEyebrow icon={<CheckCircle2 size={16} />} text={t('setup.workspaceReady')} />
      <h1>{t('setup.workspaceReady')}</h1>
      <p>{t('setup.workspaceReadyBody')}</p>
      <div className="setup-summary">
        <SummaryRow label={t('setup.workspaceRepository')} value={repositoryName} />
        <SummaryRow label={t('setup.entryFile')} value={confirmResult?.entry_path ?? config?.beancount_entry_path ?? preview?.entry_path ?? selectedEntryPath} />
        <SummaryRow label={t('setup.sidecar')} value={confirmResult?.sidecar_write_dir ?? config?.sidecar_write_dir ?? preview?.sidecar_write_dir ?? sidecar?.sidecar_write_dir ?? 'data/agent_inc'} />
        <SummaryRow label={t('setup.ledgerCheck')} value={t('status.passed')} />
      </div>
      <div className="setup-actions">
        <button className="setup-button setup-button--filled" type="button" onClick={onOpenChat}>{t('setup.openChat')}</button>
      </div>
    </div>
  )
}

export function CancelledSetupScreen({ onConnect, onSignOut }: {
  onConnect: () => void
  onSignOut: () => void
}) {
  return (
    <div className="setup-content setup-content--narrow">
      <StatusEyebrow icon={<AlertCircle size={16} />} text={t('setup.cancelSetup')} />
      <h1>{t('setup.setupCancelledTitle')}</h1>
      <p>{t('setup.cancelSetupBody')}</p>
      <div className="setup-actions">
        <button className="setup-button setup-button--filled" type="button" onClick={onConnect}>{t('setup.connectGithub')}</button>
        <button className="setup-button setup-button--text" type="button" onClick={onSignOut}>{t('auth.signOut')}</button>
      </div>
    </div>
  )
}

export function RepositoryChangedScreen({ detailsOpen, expectedHead, currentHead, onRescan, onCancel, onToggleDetails }: {
  detailsOpen: boolean
  expectedHead: string
  currentHead: string
  onRescan: () => void
  onCancel: () => void
  onToggleDetails: () => void
}) {
  return (
    <div className="setup-content setup-content--narrow">
      <StatusEyebrow icon={<RefreshCw size={16} />} text={t('setup.repositoryChangedTitle')} />
      <h1>{t('setup.repositoryChangedTitle')}</h1>
      <p>{t('setup.repositoryChangedBody')}</p>
      <div className="setup-actions">
        <button className="setup-button setup-button--filled" type="button" onClick={onRescan}>{t('setup.rescanRepository')}</button>
        <button className="setup-button setup-button--text" type="button" onClick={onCancel}>{t('setup.cancelSetup')}</button>
      </div>
      <TechnicalDetails
        open={detailsOpen}
        onToggle={onToggleDetails}
        rows={[
          [t('setup.expectedHead'), expectedHead],
          [t('setup.currentHead'), currentHead],
        ]}
      />
    </div>
  )
}

export function SetupFailedScreen({ detailsOpen, errorCode, requestId, onRetry, onToggleDetails }: {
  detailsOpen: boolean
  errorCode: string
  requestId: string
  onRetry: () => void
  onToggleDetails: () => void
}) {
  return (
    <div className="setup-content setup-content--narrow">
      <StatusEyebrow icon={<AlertCircle size={16} />} text={t('setup.setupFailed')} />
      <h1>{t('setup.setupFailed')}</h1>
      <p>{t('setup.setupFailedBody')}</p>
      <div className="setup-actions">
        <button className="setup-button setup-button--filled" type="button" onClick={onRetry}>{t('setup.tryAgain')}</button>
        <button className="setup-button setup-button--text" type="button" onClick={onToggleDetails}>{t('setup.viewDetails')}</button>
      </div>
      <TechnicalDetails
        open={detailsOpen}
        onToggle={onToggleDetails}
        rows={[
          [t('setup.errorCode'), errorCode],
          [t('setup.requestId'), requestId],
        ]}
      />
    </div>
  )
}

export function RepositoryUnavailableScreen({ kind, onPrimary, onSecondary }: {
  kind: 'unreachable' | 'auth'
  onPrimary: () => void
  onSecondary: () => void
}) {
  const auth = kind === 'auth'
  return (
    <div className="setup-content setup-content--narrow">
      <StatusEyebrow icon={<AlertCircle size={16} />} text={t('setup.workspaceRepository')} />
      <h1>{auth ? t('setup.repositoryAccessFailed') : t('setup.repositoryUnreachable')}</h1>
      <p>{auth ? t('setup.repositoryAccessFailedBody') : t('setup.repositoryUnreachableBody')}</p>
      <div className="setup-actions">
        <button className="setup-button setup-button--filled" type="button" onClick={onPrimary}>{auth ? t('setup.reconnectGithub') : t('setup.tryAgain')}</button>
        <button className="setup-button setup-button--text" type="button" onClick={onSecondary}>{auth ? t('setup.cancelSetup') : t('setup.chooseAnotherRepository')}</button>
      </div>
    </div>
  )
}
