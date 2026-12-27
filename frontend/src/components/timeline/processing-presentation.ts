import type { AgentRunActivity, ProcessingState } from '../../api/contracts/chat'
import type { Message } from '../../hooks/chat-state'
import { t } from '../../i18n'

export type ProcessingIcon = 'failed' | 'complete' | 'waiting' | 'loading' | 'technical'

export interface ActivityDetailPresentation {
  key: string
  label: string
  count: number
}

export interface ActivityGroupPresentation {
  key: string
  label: string
  activities: ActivityDetailPresentation[]
}

interface ProcessingTraceBasePresentation {
  detailGroups: ActivityGroupPresentation[]
}

export interface TechnicalTracePresentation extends ProcessingTraceBasePresentation {
  kind: 'technical'
  icon: 'technical'
}

export interface ProcessingStatusPresentation extends ProcessingTraceBasePresentation {
  kind: 'status'
  icon: Exclude<ProcessingIcon, 'technical'>
  label: string
  mutationDetail: string | null
  isComplete: boolean
  failed: boolean
}

export type ProcessingTracePresentation = TechnicalTracePresentation | ProcessingStatusPresentation

function localizedProcessingLabel(processing: ProcessingState): string | null {
  const title = processing.title ?? processing.summary
  const labels: Record<string, string> = {
    'Review outcome unknown': t('processing.reviewUnknown'),
    'Starting request': t('processing.starting'),
    'Syncing your ledger': t('processing.syncingWorkspace'),
    'Checking ledger health': t('processing.validatingLedger'),
    'Working on your request': t('processing.working'),
    'Waiting for review': t('processing.waitingForReview'),
    'Applying changes': t('processing.applyingChanges'),
    'Applying approved changes': t('processing.applyingChanges'),
    'Ledger validation needs attention': t('processing.failed.validation'),
    'Could not prepare your request': t('processing.failed.prepare'),
    'Could not sync your ledger': t('processing.failed.sync'),
    'Could not complete your request': t('processing.failed.complete'),
    Completed: t('processing.completed'),
    Failed: t('processing.failed'),
    'A proposal is ready for review.': t('processing.previewReady'),
    'The request completed.': t('processing.completed'),
    'The request failed before completion.': t('processing.failed'),
  }
  return title ? labels[title] ?? null : null
}

function processingLabel(processing: ProcessingState | null, isComplete: boolean, failed: boolean): string {
  if (processing) {
    const explicit = localizedProcessingLabel(processing)
    if (explicit) return explicit
    const labels: Record<ProcessingState['state'], string> = {
      starting: t('processing.starting'),
      syncing_workspace: t('processing.syncingWorkspace'),
      validating_ledger: t('processing.validatingLedger'),
      working: t('processing.working'),
      waiting_for_review: t('processing.waitingForReview'),
      applying_changes: t('processing.applyingChanges'),
      completed: t('processing.completed'),
      failed: t('processing.failed'),
    }
    return labels[processing.state]
  }
  if (failed) return t('processing.failed')
  if (isComplete) return t('processing.completed')
  return t('processing.working')
}

function processingMutationDetail(processing: ProcessingState | null): string | null {
  if (!processing?.ledgerMutationState) return null
  const labels: Record<NonNullable<ProcessingState['ledgerMutationState']>, string> = {
    read_only: t('processing.mutation.readOnly'),
    draft_created: t('processing.mutation.draftCreated'),
    waiting_for_review: t('processing.mutation.waitingForReview'),
    applying_changes: t('processing.mutation.applyingChanges'),
    committed: t('processing.mutation.committed'),
    reverted_or_failed_safely: t('processing.mutation.revertedSafely'),
  }
  return labels[processing.ledgerMutationState]
}

function displayKeyLabel(displayKey: string | null): string | null {
  if (!displayKey) return null
  const labels: Record<string, string> = {
    'agent.run.started': t('trace.phase.started'),
    'agent.run.completed': t('trace.phase.completed'),
    'agent.run.failed': t('trace.phase.failed'),
    'agent.git.sync_started': t('trace.phase.gitSync'),
    'agent.git.sync_completed': t('trace.phase.gitSynced'),
    'agent.git.sync_failed': t('trace.phase.failed'),
    'agent.preflight.started': t('trace.phase.validating'),
    'agent.preflight.completed': t('trace.phase.validated'),
    'agent.preflight.failed': t('trace.phase.failed'),
    'agent.planning.started': t('trace.phase.understanding'),
    'agent.planning.completed': t('trace.phase.taskSplit'),
    'agent.execution.started': t('trace.phase.drafting'),
    'agent.execution.completed': t('trace.phase.complete'),
    'agent.execution.failed': t('trace.phase.failed'),
    'agent.tools.completed': t('trace.phase.toolComplete'),
    'workflow.prepare.started': t('trace.phase.drafting'),
    'workflow.prepare.completed': t('processing.previewReady'),
    'workflow.execution.started': t('trace.phase.drafting'),
    'workflow.awaiting_approval': t('processing.previewReady'),
    'workflow.execution.completed': t('trace.phase.complete'),
    'ledger.validation.started': t('trace.phase.validating'),
    'ledger.validation.completed': t('trace.phase.validated'),
    'ledger.query.started': t('trace.phase.querying'),
    'ledger.query.completed': t('trace.phase.toolComplete'),
  }
  if (labels[displayKey]) return labels[displayKey]
  if (displayKey.startsWith('agent.task.') && displayKey.endsWith('.planned')) return t('trace.phase.taskSplit')
  if (displayKey.startsWith('agent.tool.') && displayKey.endsWith('.started')) return t('trace.phase.querying')
  if (displayKey.startsWith('agent.tool.') && displayKey.endsWith('.completed')) return t('trace.phase.toolComplete')
  if (displayKey.startsWith('agent.tool.') && displayKey.endsWith('.failed')) return t('trace.phase.toolFailed')
  if (displayKey.startsWith('agent.node.') && displayKey.endsWith('.started')) return t('trace.phase.drafting')
  if (displayKey.startsWith('agent.node.') && displayKey.endsWith('.completed')) return t('trace.phase.toolComplete')
  if (displayKey.startsWith('agent.node.') && displayKey.endsWith('.failed')) return t('trace.phase.toolFailed')
  return null
}

function humanizeToken(value: string): string {
  return value
    .replace(/^agent\.activity\./, '')
    .replace(/[_.-]+/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase())
}

function activityLabel(activity: AgentRunActivity): string {
  const displayLabel = displayKeyLabel(activity.display_key)
  if (displayLabel) return displayLabel
  if (activity.fallback_text) return activity.fallback_text
  const phase = activity.phase ?? activity.category
  const state = activity.state
  const key = `${phase}.${state}`
  const labels: Record<string, string> = {
    'run.started': t('trace.phase.started'),
    'run.completed': t('trace.phase.completed'),
    'run.failed': t('trace.phase.failed'),
    'git_sync.started': t('trace.phase.gitSync'),
    'git_sync.completed': t('trace.phase.gitSynced'),
    'preflight.started': t('trace.phase.validating'),
    'preflight.completed': t('trace.phase.validated'),
    'planning.started': t('trace.phase.understanding'),
    'planning.completed': t('trace.phase.taskSplit'),
    'workflow.started': t('trace.phase.drafting'),
    'workflow.completed': t('trace.phase.complete'),
    'tool.started': t('trace.phase.querying'),
    'tool.completed': t('trace.phase.toolComplete'),
    'tool.failed': t('trace.phase.toolFailed'),
  }
  return labels[key] ?? labels[`${activity.category}.${state}`] ?? humanizeToken(phase)
}

export function activityDetailGroups(activities: AgentRunActivity[]): ActivityGroupPresentation[] {
  const groups = new Map<string, AgentRunActivity[]>()
  for (const activity of activities.filter((item) => item.visibility === 'details' || item.safe_detail_summary)) {
    const key = activity.task_id ?? activity.phase ?? activity.category
    groups.set(key, [...(groups.get(key) ?? []), activity])
  }

  return Array.from(groups.entries()).map(([key, items]) => {
    const compacted: ActivityDetailPresentation[] = []
    for (const activity of items) {
      const label = activity.safe_detail_summary ?? activityLabel(activity)
      const last = compacted[compacted.length - 1]
      if (last?.label === label) {
        last.count += 1
      } else {
        compacted.push({ key: activity.event_id, label, count: 1 })
      }
    }
    return { key, label: humanizeToken(key), activities: compacted }
  })
}

export function shouldRenderProcessingTrace(message: Message): boolean {
  if (!message.trace && !message.processing) return false
  if (!message.processing) return true
  const isNonTerminal = message.processing.state !== 'completed'
    && message.processing.state !== 'failed'
    && message.processing.state !== 'waiting_for_review'
  const hasFinalStructuredOutput = Boolean(
    message.blocks?.length
    || message.pendingAction
    || message.pendingActions?.length,
  )
  if (isNonTerminal && !message.isStreaming && hasFinalStructuredOutput) return false
  return true
}

export function processingTracePresentation(message: Message): ProcessingTracePresentation | null {
  if (!shouldRenderProcessingTrace(message)) return null
  const activities = [...(message.trace?.activities ?? [])].sort((a, b) => a.sequence - b.sequence)
  const detailGroups = activityDetailGroups(activities)
  if (!message.processing) {
    return detailGroups.length > 0 ? { kind: 'technical', icon: 'technical', detailGroups } : null
  }

  const isComplete = message.processing.state === 'completed' || message.processing.state === 'failed'
  const failed = message.trace?.status === 'failed' || message.processing.state === 'failed'
  const icon: ProcessingStatusPresentation['icon'] = message.processing.state === 'failed'
    ? 'failed'
    : message.processing.state === 'completed' || isComplete
      ? 'complete'
      : message.processing.state === 'waiting_for_review'
        ? 'waiting'
        : 'loading'

  return {
    kind: 'status',
    icon,
    label: processingLabel(message.processing, isComplete, failed),
    mutationDetail: processingMutationDetail(message.processing),
    isComplete,
    failed,
    detailGroups,
  }
}
