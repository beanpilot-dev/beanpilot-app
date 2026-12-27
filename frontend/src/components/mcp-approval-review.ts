import type { McpProposalReview } from '../api/contracts/mcp'
import { t } from '../i18n'
import type { MessageKey } from '../i18n'

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}
export function failureState(code: unknown): string | null {
  switch (code) {
    case 'PROPOSAL_EXPIRED': return 'expired'
    case 'PROPOSAL_REVOKED': return 'revoked'
    case 'PREVIEW_REQUIRED': return 'preview_required'
    case 'HEAD_CONFLICT': return 'conflict'
    case 'PUSH_REJECTED': return 'push_rejected'
    case 'DISPATCH_OUTCOME_UNKNOWN':
    case 'OPERATION_RECONCILIATION_REQUIRED': return 'reconciliation_required'
    default: return null
  }
}

export function proposalState(proposal: McpProposalReview, now = Date.now()): string {
  const operation = proposal.operation
  if (operation?.status === 'reconciliation_required' || proposal.status === 'reconciliation_required') {
    return 'reconciliation_required'
  }
  if (proposal.status === 'invalidated' || proposal.status === 'failed' || operation?.status === 'failed') {
    return failureState(operation?.failure_code ?? proposal.failure_code)
      ?? (proposal.status === 'invalidated' ? 'revoked' : 'failed')
  }
  if (proposal.status === 'queued' && operation?.status === 'dispatching') return 'dispatching'
  if (proposal.status === 'active') {
    const expires = Date.parse(proposal.expires_at)
    if (!Number.isFinite(expires) || operation) return 'unknown'
    if (expires <= now) return 'expired'
  }
  return ['active', 'queued', 'dispatching', 'succeeded', 'rejected', 'expired', 'revoked'].includes(proposal.status) ? proposal.status : 'unknown'
}

export function proposalCopy(state: string): { title: string; body: string } {
  const key = state === 'rejected' ? 'rejectedTitle' : state
  return { title: t(`mcpApproval.${key}` as MessageKey), body: t(`mcpApproval.${state}Body` as MessageKey) }
}
export function reviewOperations(review: Record<string, unknown> | null): Record<string, unknown>[] {
  if (!review) return []
  if (Array.isArray(review.operations)) return review.operations.map((operation) => asRecord(operation) ?? { content: operation })
  return [review]
}
export function operationTitle(operation: Record<string, unknown>): string {
  const kind = typeof operation.kind === 'string' ? operation.kind : ''
  const known = ['transaction_preview', 'transaction_update_preview', 'transaction_delete_preview', 'account_open_preview', 'account_close_preview', 'price_preview', 'balance_reconciliation_preview', 'bulk_import_preview']
  if (known.includes(kind)) return t(`mcpApproval.${kind}` as MessageKey)
  if (typeof operation.summary === 'string') return operation.summary
  if (typeof operation.title === 'string') return operation.title
  return t('mcpApproval.change')
}
export function reviewValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null) return '—'
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.map(reviewValue).join('\n')
  const record = asRecord(value)
  return record ? Object.entries(record).map(([key, item]) => `${key.replace(/_/g, ' ')}: ${reviewValue(item)}`).join('\n') : '—'
}
