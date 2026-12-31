import type { ApprovalIndicator } from '../hooks/useApprovalSummary'
import { t } from '../i18n'

export function approvalLabel({ summary }: ApprovalIndicator) {
  const count = summary?.pending_count
  const verify = summary?.reconciliation_count
  return [t('approvals.title'), count ? t('approvals.summaryPending', { count }) :
    summary !== undefined && count == null ? t('approvals.countUnknown') : '',
  verify ? t('approvals.summaryCheck', { count: verify }) : ''].filter(Boolean).join(' · ')
}

export function ApprovalBadge({ summary }: ApprovalIndicator) {
  const count = summary?.pending_count
  const verify = summary?.reconciliation_count
  const unavailable = summary !== undefined && count == null
  if (!count && !verify && !unavailable) return null
  return <span aria-hidden="true" className="approval-badge">
    {!!count && <span>{count > 99 ? '99+' : count}</span>}
    {!!verify && <i />}
    {unavailable && <small>?</small>}
  </span>
}
