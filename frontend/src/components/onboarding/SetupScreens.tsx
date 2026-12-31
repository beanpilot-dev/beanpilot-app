import { ArrowRight, Check, Eye, FilePlus2, GitBranch, GitCommitHorizontal, Github } from 'lucide-react'
import type { OnboardingPreviewResult } from '../../api/contracts/onboarding'
import { LedgerAddition } from '../LedgerSummary'
import { t } from '../../i18n'

export function MultipleRepositoryRecoveryScreen({ onReconnect, onInstall }: {
  onReconnect: () => void
  onInstall: () => void
}) {
  return (
    <div className="setup-content">
      <h1>{t('setup.multipleRepositoriesTitle')}</h1>
      <p>{t('setup.multipleRepositoriesBody')}</p>
      <div className="setup-tonal">
        <strong>{t('setup.multipleRepositoriesActionTitle')}</strong>
        <span>{t('setup.multipleRepositoriesActionBody')}</span>
      </div>
      <div className="setup-actions">
        <button className="link" type="button" onClick={onInstall}>{t('setup.installGithubApp')}</button>
        <button className="workspace-button workspace-button--primary" type="button" onClick={onReconnect}>{t('access.reconnect')}</button>
      </div>
    </div>
  )
}

export function RepositoryLine({ repository, branch, head }: { repository: string; branch: string; head?: string | null }) {
  return <div className="target">
    <span><Github size={16} aria-hidden="true" /><bdi>{repository}</bdi></span>
    <span><GitBranch size={14} aria-hidden="true" /><bdi>{branch}</bdi></span>
    {head && <span title={head}><GitCommitHorizontal size={15} aria-hidden="true" /><code>{head.slice(0, 7)}</code></span>}
  </div>
}

export function CleanRepositoryScreen({ ledgerTitle, repository, onLedgerTitleChange, onPreviewInitialize, onChooseAnotherRepository, busy }: {
  ledgerTitle: string
  repository?: { full_name: string; branch: string } | null
  onLedgerTitleChange: (value: string) => void
  onPreviewInitialize: () => void
  onChooseAnotherRepository: () => void
  busy: string | null
}) {
  return (
    <form className="setup-content" onSubmit={event => {
      event.preventDefault()
      if (!busy && ledgerTitle.trim()) onPreviewInitialize()
    }}>
      <h1>{t('setup.initializeLedger')}</h1>
      {repository && <RepositoryLine repository={repository.full_name} branch={repository.branch} />}
      <label className="setup-field">
        <span>{t('setup.ledgerName')}</span>
        <input value={ledgerTitle} onChange={(event) => onLedgerTitleChange(event.target.value)} placeholder={t('setup.ledgerNamePlaceholder')} maxLength={80} required />
      </label>
      <div className="ledger-row">
        <FilePlus2 size={19} aria-hidden="true"/>
        <div><b>{t('access.entryFile')}</b><small><code>data/main.beancount</code></small></div>
      </div>
      <div className="setup-actions">
        <button className="link quiet" type="button" onClick={onChooseAnotherRepository} disabled={!!busy}>{t('access.selectOther')}</button>
        <button className="workspace-button workspace-button--primary" type="submit" disabled={!!busy || !ledgerTitle.trim()}>
          <ArrowRight size={16} aria-hidden="true"/>{busy === 'initialize_ledger' ? t('access.preview') : t('access.previewInit')}
        </button>
      </div>
    </form>
  )
}

export function InitializePreviewScreen({ preview, repository, onConfirm, onBack, canInitialize }: {
  canInitialize: boolean
  preview: OnboardingPreviewResult
  repository: { full_name: string; branch: string } | null | undefined
  onConfirm: () => void
  onBack: () => void
}) {
  const entry = preview.entry_path
  const content = entry && preview.initial_files?.[entry]
  const valid = preview.status === 'preview' && preview.operation === 'initialize_ledger' && preview.preview_id
    && repository && preview.repository === repository.full_name && preview.branch === repository.branch
    && entry === 'data/main.beancount' && typeof content === 'string' && content.length > 0
    && Object.keys(preview.initial_files).length === 1 && preview.changes?.length === 1
    && preview.changes[0].action === 'create' && preview.changes[0].path === entry
    && !preview.sidecar_main_path && !preview.sidecar_write_dir && !preview.include_line
  return (
    <div className="setup-content">
      <h1>{t('access.confirmNewLedger')}</h1>
      {repository && <RepositoryLine repository={repository.full_name} branch={repository.branch} head={valid ? preview.head_sha : null} />}
      {valid && <>
        <span className="visually-hidden">{t('setup.createEntryFile')} · {t('access.pending')}</span>
        <LedgerAddition file={entry} content={content}/>
      </>}
      {!valid || !canInitialize ? <p role="alert" className="access-error">{valid ? t('access.denied') : t('access.stale')}</p>
        : <p className="ledger-note"><Eye size={17} aria-hidden="true"/>{t('access.initDetail')}</p>}
      <div className="setup-actions">
        <button className="link quiet" type="button" onClick={onBack}>{t('setup.back')}</button>
        {valid && <button className="workspace-button workspace-button--primary" type="button" disabled={!canInitialize} onClick={onConfirm}>
          <Check size={16} aria-hidden="true"/>{t('access.confirmInit')}</button>}
      </div>
    </div>
  )
}
