import { Dialog } from '../Dialog'
import { CodeLine } from './SetupPrimitives'
import { t } from '../../i18n'

export type DialogKind = 'cancel' | 'initialize_ledger' | 'install_sidecar' | null

interface SetupDialogsProps {
  dialog: DialogKind
  busy: string | null
  includeLine: string
  onClose: () => void
  onCancelSetup: () => void
  onConfirmInitialize: () => void
  onConfirmInstallSidecar: () => void
}

export function SetupDialogs({
  dialog,
  busy,
  includeLine,
  onClose,
  onCancelSetup,
  onConfirmInitialize,
  onConfirmInstallSidecar,
}: SetupDialogsProps) {
  if (!dialog) return null

  return (
    <Dialog className="setup-dialog" labelledBy="setup-dialog-title" busy={Boolean(busy)} onClose={onClose}>
      {dialog === 'cancel' && (
        <>
          <h2 id="setup-dialog-title">{t('setup.cancelSetupTitle')}</h2>
          <p>{t('setup.cancelSetupBody')}</p>
          <div className="ui-dialog__actions">
            <button autoFocus className="workspace-button" type="button" disabled={Boolean(busy)} onClick={onClose}>{t('setup.stayInSetup')}</button>
            <button className="workspace-button workspace-button--danger" type="button" onClick={onCancelSetup} disabled={busy === 'cancel'}>{t('setup.cancelSetup')}</button>
          </div>
        </>
      )}
      {dialog === 'initialize_ledger' && (
        <>
          <h2 id="setup-dialog-title">{t('setup.initializeLedgerQuestion')}</h2>
          <p>{t('setup.initializeLedgerDialogBody')}</p>
          <p>{t('setup.noChangesUntilConfirm')}</p>
          <div className="ui-dialog__actions">
            <button autoFocus className="workspace-button" type="button" disabled={Boolean(busy)} onClick={onClose}>{t('conversation.cancel')}</button>
            <button className="workspace-button workspace-button--primary" type="button" onClick={onConfirmInitialize} disabled={busy === 'confirm-initialize_ledger'}>{t('setup.initializeLedger')}</button>
          </div>
        </>
      )}
      {dialog === 'install_sidecar' && (
        <>
          <h2 id="setup-dialog-title">{t('setup.installSidecarQuestion')}</h2>
          <p>{t('setup.installSidecarDialogBody')}</p>
          <p>{t('setup.includeLineOnlyChange')}</p>
          <CodeLine>{includeLine}</CodeLine>
          <p>{t('setup.futureWritesSidecar')}</p>
          <div className="ui-dialog__actions">
            <button autoFocus className="workspace-button" type="button" disabled={Boolean(busy)} onClick={onClose}>{t('conversation.cancel')}</button>
            <button className="workspace-button workspace-button--primary" type="button" onClick={onConfirmInstallSidecar} disabled={busy === 'confirm-install_sidecar'}>{t('setup.installSidecar')}</button>
          </div>
        </>
      )}
    </Dialog>
  )
}
