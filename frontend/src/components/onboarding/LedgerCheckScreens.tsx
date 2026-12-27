import { AlertCircle, CheckCircle2, Loader2 } from 'lucide-react'
import { Checklist, ReadOnlyNote, StatusEyebrow, TechnicalDetails } from './SetupPrimitives'
import { t } from '../../i18n'

const LEDGER_CHECK_ITEMS: Array<[string, boolean]> = [
  [t('setup.fileExists'), false],
  [t('setup.pathInsideRepository'), false],
  [t('setup.beancountSyntaxValid'), false],
  [t('setup.beanCheckPassed'), false],
  [t('setup.accountsCanBeListed'), false],
]

export function RunningLedgerCheckScreen() {
  return (
    <div className="setup-content">
      <StatusEyebrow icon={<Loader2 className="spin" size={16} />} text={t('setup.runLedgerCheck')} />
      <h1>{t('setup.runningLedgerCheck')}</h1>
      <p>{t('setup.runningLedgerCheckBody')}</p>
      <ReadOnlyNote />
      <Checklist
        items={[
          [t('setup.fileExists'), true],
          [t('setup.pathInsideRepository'), true],
          [t('setup.beancountSyntaxValid'), true],
          [t('setup.beanCheckPassed'), true],
          [t('setup.accountsCanBeListed'), false],
        ]}
      />
    </div>
  )
}

export function LedgerCheckPassedScreen({ onNext, onBack }: {
  onNext: () => void
  onBack: () => void
}) {
  return (
    <div className="setup-content">
      <StatusEyebrow icon={<CheckCircle2 size={16} />} text={t('setup.runLedgerCheck')} />
      <h1>{t('setup.ledgerCheckPassedTitle')}</h1>
      <p>{t('setup.entryValidForSidecar')}</p>
      <Checklist items={LEDGER_CHECK_ITEMS} />
      <div className="setup-actions">
        <button className="setup-button setup-button--filled" type="button" onClick={onNext}>{t('setup.next')}</button>
        <button className="setup-button setup-button--text" type="button" onClick={onBack}>{t('setup.back')}</button>
      </div>
    </div>
  )
}

export function LedgerCheckFailedScreen({ detailsOpen, errorCode, requestId, onChooseAnotherEntryFile, onToggleDetails }: {
  detailsOpen: boolean
  errorCode: string
  requestId: string
  onChooseAnotherEntryFile: () => void
  onToggleDetails: () => void
}) {
  return (
    <div className="setup-content setup-content--narrow">
      <StatusEyebrow icon={<AlertCircle size={16} />} text={t('setup.runLedgerCheck')} />
      <h1>{t('setup.ledgerCheckFailedTitle')}</h1>
      <p>{t('setup.ledgerCheckFailedBody')}</p>
      <div className="setup-actions">
        <button className="setup-button setup-button--filled" type="button" onClick={onChooseAnotherEntryFile}>{t('setup.chooseAnotherEntryFile')}</button>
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
