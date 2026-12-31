import { Check, CheckCircle2 } from 'lucide-react'
import type { GuideChange } from '../api/guide'
import { t } from '../i18n'

interface Props {
  guideAction?: GuideChange['action']
  busy: boolean
  canApprove: boolean
  onDecide: (approve: boolean) => void
}

/** Validation belongs to the reviewed candidate. Only a separate receipt confirms publication. */
export function ApprovalActions({ guideAction, busy, canApprove, onDecide }: Props) {
  const destructive = guideAction === 'clear' || guideAction === 'remove'
  const approve = guideAction === 'clear' ? t('guide.confirmClear')
    : guideAction === 'remove' ? t('guide.confirmRemove')
      : guideAction ? t('guide.save') : t('mcpApproval.approve')
  return <div className="approval-decision mcp-review__actions">
    {canApprove && <span className="mcp-review__validation" title={guideAction ? undefined : t('mcpApproval.applyNote')}>
      <CheckCircle2 size={16} aria-hidden="true" />{t(guideAction ? 'guide.validated' : 'mcpApproval.validated')}
    </span>}
    <div className="approval-buttons">
      <button type="button" className="approval-reject" disabled={busy || !canApprove}
        onClick={() => onDecide(false)}>{t('mcpApproval.reject')}</button>
      <button type="button" className={'workspace-button workspace-button--' + (destructive ? 'danger' : 'primary')}
        disabled={busy || !canApprove} onClick={() => onDecide(true)}>
        <Check size={16} aria-hidden="true" />{busy && canApprove ? t('auth.pleaseWait') : approve}
      </button>
    </div>
  </div>
}
