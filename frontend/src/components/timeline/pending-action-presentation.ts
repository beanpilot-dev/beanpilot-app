import type { PendingActionDisplaySummary, PendingActionSummary } from '../../api/contracts/chat'
import { t } from '../../i18n'

export type PendingActionTone = 'success' | 'warning' | 'error'

export interface PendingActionStatePresentation {
  executable: boolean
  label: string
  tone: PendingActionTone
}

export interface ReconciliationPresentation {
  facts: Array<{ label: string; value: string }>
  warning: string | null
  generatedStatements: string | null
}

export interface DeletionPresentation {
  directive: string
  sourcePath: string | null
  sourceStartLine: number | null
  sourceEndLine: number | null
  classification: string | null
}

export interface PendingActionPresentation {
  title: string | null
  summary: string
  diff: string
  validation: string | null
  timestamp: string | null
  state: PendingActionStatePresentation
  reconciliation: ReconciliationPresentation | null
  deletion: DeletionPresentation | null
}

export interface ChangeSetPresentation {
  summary: string
  executableCount: number
}

export function isExecutablePendingAction(action: PendingActionSummary): boolean {
  const state = action.state ?? 'pending'
  return state === 'pending' || state === 'awaiting_approval' || state === 'active'
}

export function pendingActionStatePresentation(action: PendingActionSummary): PendingActionStatePresentation {
  if (isExecutablePendingAction(action)) {
    return { executable: true, label: t('agent.previewReady'), tone: 'warning' }
  }

  const state = action.state ?? ''
  if (state === 'applying' || state === 'claimed') {
    return { executable: false, label: t('processing.applyingChanges'), tone: 'warning' }
  }
  if (state === 'applied' || state === 'confirmed') {
    return { executable: false, label: t('approvalResolution.committed'), tone: 'success' }
  }
  if (state === 'failed') {
    return { executable: false, label: t('approvalResolution.failed'), tone: 'error' }
  }
  if (state === 'expired') {
    return { executable: false, label: t('approvalResolution.expired'), tone: 'error' }
  }
  if (state === 'discarded') {
    return { executable: false, label: t('approvalResolution.discarded'), tone: 'warning' }
  }
  if (state === 'superseded') {
    return { executable: false, label: t('approvalResolution.requestChanged'), tone: 'warning' }
  }
  return { executable: false, label: t('approvalResolution.resolved'), tone: 'warning' }
}

export function reconciliationPresentation(display: PendingActionDisplaySummary | null): ReconciliationPresentation | null {
  if (display?.kind !== 'balance_reconciliation_preview') return null

  const cutoff = display.cutoff === 'end_of_day' ? t('agent.reconciliationEndOfDay')
    : display.cutoff === 'start_of_day' ? t('agent.reconciliationStartOfDay')
      : null
  const assertionStatus = display.assertion_status === 'will_verify'
    ? t('agent.reconciliationAssertionWillVerify')
    : null
  const facts = [
    [t('agent.reconciliationObservedDate'), display.observed_date],
    [t('agent.reconciliationCutoff'), cutoff],
    [t('agent.reconciliationAssertionDate'), display.assertion_date],
    [t('agent.reconciliationCurrent'), display.current_balance],
    [t('agent.reconciliationTarget'), display.target_balance],
    [t('agent.reconciliationAdjustment'), display.adjustment],
    [t('agent.reconciliationAdjustmentAccount'), display.adjustment_account],
    [t('agent.reconciliationAssertion'), assertionStatus],
  ].filter((fact): fact is [string, string] => Boolean(fact[1]))
  return {
    facts: facts.map(([label, value]) => ({ label, value })),
    warning: display.warning ?? null,
    generatedStatements: display.generated_statements ?? display.diff ?? null,
  }
}

export function pendingActionPresentation(action: PendingActionSummary): PendingActionPresentation {
  const display = action.display_summary
  const displayObject = display && typeof display === 'object' ? display : null
  const title = displayObject
    ? displayObject.title ?? null
    : action.title ?? action.action_type ?? null
  const summary = typeof display === 'string'
    ? display
    : displayObject?.summary
      ?? displayObject?.description
      ?? action.summary
      ?? action.description
      ?? ''
  const diff = displayObject
    ? displayObject.diff ?? displayObject.patch ?? ''
    : action.diff ?? action.patch ?? ''
  const validation = displayObject
    ? displayObject.validation_summary ?? null
    : action.validation_summary ?? null
  const timestampValue = action.resolved_at ?? action.created_at ?? null
  const timestampDate = timestampValue ? new Date(timestampValue) : null
  const timestamp = timestampDate && !Number.isNaN(timestampDate.getTime())
    ? timestampDate.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
    : null

  let deletion: DeletionPresentation | null = null
  if (displayObject?.kind === 'transaction_delete_preview') {
    const directive = displayObject.removed_directive ?? null
    if (typeof directive === 'string' && directive.trim()) {
      deletion = {
        directive,
        sourcePath: displayObject.source_path ?? null,
        sourceStartLine: displayObject.source_start_line ?? null,
        sourceEndLine: displayObject.source_end_line ?? null,
        classification: displayObject.deletion_classification ?? null,
      }
    }
  }

  return {
    title,
    summary,
    diff,
    validation,
    timestamp,
    state: pendingActionStatePresentation(action),
    reconciliation: reconciliationPresentation(displayObject),
    deletion,
  }
}

export function changeSetPresentation(actions: PendingActionSummary[]): ChangeSetPresentation {
  const appliedCount = actions.filter((action) => {
    const state = action.state ?? ''
    return state === 'applied' || state === 'confirmed'
  }).length
  const failedCount = actions.filter((action) => action.state === 'failed').length
  const executableCount = actions.filter(isExecutablePendingAction).length
  const summary = failedCount > 0
    ? t('agent.changeSetApplied', { applied: appliedCount, total: actions.length })
    : executableCount > 0
      ? t('agent.changeSetReady', { count: actions.length })
      : t('agent.changeSetApplied', { applied: appliedCount, total: actions.length })

  return { summary, executableCount }
}
