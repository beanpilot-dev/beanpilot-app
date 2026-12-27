import { AlertCircle, CheckCircle2, Github } from 'lucide-react'
import type { OnboardingCandidate } from '../../api/contracts/onboarding'
import { t } from '../../i18n'
import { FileOption, StatusEyebrow } from './SetupPrimitives'

export function OneCandidateScreen({ candidate, path, busy, onUse, onChooseAnotherPath }: {
  candidate: OnboardingCandidate | undefined
  path: string
  busy: string | null
  onUse: () => void
  onChooseAnotherPath: () => void
}) {
  return (
    <div className="setup-content">
      <StatusEyebrow icon={<CheckCircle2 size={16} />} text={t('setup.chooseEntryFile')} />
      <h1>{t('setup.entryFoundTitle')}</h1>
      <p>{t('setup.entryFoundBody')}</p>
      <FileOption candidate={candidate ?? { path }} selected recommended />
      <div className="setup-actions">
        <button className="setup-button setup-button--filled" type="button" onClick={onUse} disabled={!path || busy === 'entry'}>{t('setup.useThisEntryFile')}</button>
        <button className="setup-button setup-button--text" type="button" onClick={onChooseAnotherPath}>{t('setup.chooseAnotherPath')}</button>
      </div>
    </div>
  )
}

export function MultipleCandidatesScreen({ repositoryName, candidates, selectedEntryPath, busy, onSelect, onManualEntry, onConfirm }: {
  repositoryName: string
  candidates: OnboardingCandidate[]
  selectedEntryPath: string
  busy: string | null
  onSelect: (path: string) => void
  onManualEntry: () => void
  onConfirm: () => void
}) {
  return (
    <div className="setup-content">
      <StatusEyebrow icon={<Github size={16} />} text={repositoryName} />
      <h1>{t('setup.chooseEntryFile')}</h1>
      <p>{t('setup.multipleEntryFilesBody')}</p>
      <p className="setup-helper">{t('setup.multipleEntryFilesHint')}</p>
      <div className="setup-file-list">
        {candidates.map((candidate, index) => (
          <FileOption
            key={candidate.path}
            candidate={candidate}
            selected={selectedEntryPath === candidate.path}
            recommended={index === 0}
            onSelect={() => onSelect(candidate.path)}
          />
        ))}
      </div>
      <div className="setup-actions setup-actions--split">
        <button className="setup-button setup-button--text" type="button" onClick={onManualEntry}>{t('setup.enterPathManually')}</button>
        <button className="setup-button setup-button--filled" type="button" onClick={onConfirm} disabled={!selectedEntryPath || busy === 'entry'}>{t('setup.confirmEntryFile')}</button>
      </div>
    </div>
  )
}

export function ManualEntryScreen({ manualEntryPath, backLabel, busy, onChange, onCheck, onBack, onChooseAnotherRepository }: {
  manualEntryPath: string
  backLabel: string
  busy: string | null
  onChange: (value: string) => void
  onCheck: () => void
  onBack: () => void
  onChooseAnotherRepository: () => void
}) {
  return (
    <div className="setup-content setup-content--narrow">
      <StatusEyebrow icon={<AlertCircle size={16} />} text={t('setup.chooseEntryFile')} />
      <h1>{t('setup.entryNotFoundTitle')}</h1>
      <p>{t('setup.entryNotFoundBody')}</p>
      <label className="setup-field">
        <span>{t('setup.entryFilePath')}</span>
        <input value={manualEntryPath} onChange={(event) => onChange(event.target.value)} placeholder="data/main.beancount" />
        <small>{t('setup.entryFilePathHint')}</small>
      </label>
      <div className="setup-actions">
        <button className="setup-button setup-button--filled" type="button" onClick={onCheck} disabled={!manualEntryPath.trim() || busy === 'entry'}>{t('setup.checkEntryFile')}</button>
        <button className="setup-button setup-button--text" type="button" onClick={onBack}>{backLabel}</button>
        <button className="setup-button setup-button--text" type="button" onClick={onChooseAnotherRepository} disabled={busy === 'choose-repository'}>{t('setup.chooseAnotherRepository')}</button>
      </div>
    </div>
  )
}
