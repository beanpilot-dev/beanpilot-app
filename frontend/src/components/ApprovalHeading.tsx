import { RotateCw } from 'lucide-react'
import type { ApprovalItem } from '../api/contracts/approvals'
import { t } from '../i18n'
import { reviewOperations } from './mcp-approval-review'

function transactionTitle(type: 'insert' | 'replace' | 'delete', count: number) {
  if (type === 'replace') return count === 1 ? t('mcpApproval.transaction_update_preview')
    : t('approvals.updatedTransactions', { count })
  if (type === 'delete') return count === 1 ? t('mcpApproval.transaction_delete_preview')
    : t('approvals.deletedTransactions', { count })
  return count === 1 ? t('mcpApproval.transaction_preview') : t('approvals.addedTransactions', { count })
}

export function mcpReviewTitle(review?: Record<string, unknown> | null) {
  const operations = reviewOperations(review ?? null)
  const type = operations[0]?.type
  if ((type === 'insert' || type === 'replace' || type === 'delete')
    && operations.every(row => row.kind === 'transaction' && row.type === type)) {
    return transactionTitle(type, operations.length)
  }
  return t('mcpApproval.changes')
}

export function approvalHeading(item: ApprovalItem) {
  const { counts, kind } = item
  const actions = counts && (['insert', 'replace', 'delete'] as const).filter(key => counts[key] > 0)
  if (kind === 'transaction' && counts && actions?.length === 1) {
    return { title: transactionTitle(actions[0], counts[actions[0]]) }
  }
  const title = kind === 'price' || kind === 'guide_change' || kind === 'transaction'
    ? t(`approvals.${kind}`) : t('approvals.change_set')
  const description = counts && actions?.map(key => t(`approvals.${key}`, { count: counts[key] })).join(' · ')
  return { title, description }
}

export function RefreshApproval({ updating, onRefresh }: { updating: boolean; onRefresh: () => void }) {
  return <button type="button" className="icon-btn approval-refresh" disabled={updating} onClick={onRefresh}
    aria-label={t('approvals.refresh')} title={t('approvals.refresh')}>
    <RotateCw size={18} aria-hidden="true" />
  </button>
}
