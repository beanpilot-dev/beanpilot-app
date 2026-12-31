import type { AgentRunActivity, ProcessingState } from '../../api/contracts/chat'
import type { ToolDetail } from '../../api/tool-details'
import type { Message } from '../../hooks/chat-state'
import { pendingActionFromBlock } from '../../hooks/chat-utils'
import { t } from '../../i18n'

// Keep this list aligned with Core's public_tool_name(). Never use a task ID,
// actor, display argument, fallback or summary as a visible tool label.
const PUBLIC_TOOLS = [
  'ledger_status', 'ledger_accounts', 'ledger_directives', 'ledger_get_directive',
  'ledger_inventory', 'ledger_query', 'ledger_simulate', 'prepare_change_set',
  'prepare_guide_change', 'market_fetch_price', 'attachment_read', 'attachment_search',
  'run_code',
] as const

type ToolName = typeof PUBLIC_TOOLS[number]
export interface ToolStep {
  key: string
  name?: ToolName
  state: 'started' | 'completed' | 'failed' | 'unreported'
  detail?: ToolDetail
  review?: string
}

function publicTool(activity: AgentRunActivity) {
  return PUBLIC_TOOLS.find(name => activity.display_key === `agent.tool.${name}.${activity.state}`)
}

function localizedProcessingLabel(processing: ProcessingState): string | null {
  const title = processing.title ?? processing.summary
  const labels: Record<string, string> = {
    'Review outcome unknown': t('processing.reviewUnknown'),
    POST_APPROVAL_RUNNING: t('processing.resuming'),
    POST_APPROVAL_PAUSED: t('processing.resumePaused'),
    POST_APPROVAL_FAILED: t('processing.resumeFailed'),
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
  return title && Object.prototype.hasOwnProperty.call(labels, title) ? labels[title] : null
}

function processingLabel(processing: ProcessingState | null, isComplete: boolean, failed: boolean): string {
  if (failed && processing?.state !== 'failed') return t('processing.failed')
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
  if (Object.prototype.hasOwnProperty.call(labels, displayKey)) return labels[displayKey]
  return null
}

// A name (and even a task ID) may be reused. Reserve exact pairs before the
// legacy FIFO pass, including when two same-name calls end in reverse order.
function pairCalls(activities: AgentRunActivity[], message: Message, calls: readonly ToolDetail[]) {
  const starts = new Map<number, ToolDetail>()
  const ends = new Set<number>()
  if (calls.length) {
    const bySequence = new Map(activities.map(row => [row.sequence, row]))
    for (const call of calls) {
      const start = bySequence.get(call.start_sequence)
      const end = bySequence.get(call.end_sequence)
      if (call.run_id !== message.trace?.id || !start || !end || starts.has(start.sequence) || ends.has(end.sequence)
        || start.category !== 'tool' || end.category !== 'tool' || start.state !== 'started'
        || end.state !== (call.outcome === 'failed' ? 'failed' : 'completed')
        || start.task_id !== end.task_id || publicTool(start) !== call.tool_name || publicTool(end) !== call.tool_name
        || (end.display_args?.detail_start_sequence !== undefined && end.display_args.detail_start_sequence !== start.sequence)
        || (call.workflow_id && call.workflow_id !== message.trace?.workflow_id)) continue
      starts.set(start.sequence, call)
      ends.add(end.sequence)
    }
  }
  return { starts, ends }
}

function activityDetails(message: Message, calls: readonly ToolDetail[]) {
  const trace = message.trace
  // Outside the recent-run window the message has only a lookup reference.
  // There are no separate status rows to join. Use the authorized pairs
  // returned for this one run, without recreating any missing events.
  if (!trace && message.storedToolRun) {
    const stored = message.storedToolRun
    const steps: ToolStep[] = []
    for (const call of calls) {
      const name = PUBLIC_TOOLS.find(id => id === call.tool_name)
      if (!name || call.run_id !== stored.id || (call.workflow_id && call.workflow_id !== stored.workflow_id)) continue
      steps.push({ key: String(call.start_sequence), name, state: call.outcome === 'failed' ? 'failed' : 'completed',
        detail: call, review: call.workflow_id })
    }
    return { steps, milestones: [], count: undefined }
  }
  const activities = [...new Map((trace?.activities ?? [])
    .filter(row => row.run_id === trace?.id && (row.visibility === 'timeline' || row.visibility === 'details'))
    .map(row => [row.event_id, row])).values()].sort((a, b) => a.sequence - b.sequence)
  const steps: ToolStep[] = []
  const milestones: string[] = []
  const pending = new Map<string, number[]>()
  const pairs = pairCalls(activities, message, calls)
  let count: number | undefined
  for (const activity of activities) {
    const { state, display_key: key } = activity
    if (activity.category !== 'tool') {
      // Only a completed workflow carries the whole-turn execution count.
      // Events may be incomplete, retried, or contain just a deferred start.
      if (activity.category === 'workflow' && state === 'completed'
        && (key === 'workflow.execution.completed' || key === 'workflow.awaiting_approval')) {
        const reported = activity.display_args?.tool_count
        if (typeof reported === 'number' && Number.isSafeInteger(reported) && reported >= 0) count = reported
      }
      const label = displayKeyLabel(key)
      if (label && label !== milestones[milestones.length - 1]) milestones.push(label)
      continue
    }
    if (state !== 'started' && state !== 'completed' && state !== 'failed') continue
    const name = publicTool(activity)
    if (pairs.ends.has(activity.sequence)) continue
    const detail = pairs.starts.get(activity.sequence)
    if (detail) {
      steps.push({ key: activity.event_id, name, state: detail.outcome === 'failed' ? 'failed' : 'completed',
        detail, review: detail.workflow_id })
      continue
    }
    // Core can reuse the same task label for several executions. Keep each
    // observed result in order and replace only a matching unfinished start.
    if (name) {
      const task = name + ':' + (activity.task_id ?? '')
      const open = pending.get(task) ?? []
      if (state === 'started') {
        open.push(steps.length)
        pending.set(task, open)
      } else {
        const index = open.shift()
        if (index !== undefined) {
          steps[index].state = state
          continue
        }
      }
    }
    steps.push({ key: activity.event_id, name, state })
  }
  const live = (trace?.status === 'running' || trace?.status === 'queued') && message.isStreaming !== false
    && !['completed', 'failed', 'waiting_for_review', 'applying_changes'].includes(message.processing?.state ?? '')
  if (!live) {
    for (const step of steps) if (step.state === 'started') step.state = 'unreported'
    // Older runs sometimes ended at a deferred tool start. Only an actual
    // preview on the same workflow proves the hand-off. It never proves apply.
    const workflow = trace?.workflow_id
    const prepares = steps.filter(step => step.name === 'prepare_change_set' && step.state !== 'failed')
    if (workflow && prepares.length === 1 && (message.pendingAction?.workflow_id === workflow
      || message.pendingActions?.some(action => action.workflow_id === workflow)
      || message.blocks?.some(block => pendingActionFromBlock(block)?.workflow_id === workflow))) {
      prepares[0].state = 'completed'
      prepares[0].review = workflow
    }
  }
  return { steps, milestones, count }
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
  if (isNonTerminal && !message.isStreaming && (hasFinalStructuredOutput || message.isStreaming === false)) return false
  return true
}

export function processingTracePresentation(message: Message, calls: readonly ToolDetail[] = []) {
  if (!message.trace && !message.processing && !message.storedToolRun) return null
  const { steps, milestones, count } = activityDetails(message, calls)
  // The pending preview already owns the review or publication indicator.
  const review = (message.processing?.state === 'waiting_for_review' || message.processing?.state === 'applying_changes')
    && Boolean(message.pendingAction || message.pendingActions?.length)
  const processing = shouldRenderProcessingTrace(message) && !review ? message.processing ?? null : null
  const failed = processing?.state === 'failed' || (message.trace ?? message.storedToolRun)?.status === 'failed'
  const completed = review || processing?.state === 'completed' || !processing && !message.isStreaming
  const active = !completed && !failed
  const tools = steps.length > 0 || Boolean(count) || Boolean(message.storedToolRun)
  if (!processing && !active && !failed && !tools && !milestones.length) return null
  const title = failed || active || (processing && !tools)
    ? processingLabel(processing, completed, failed)
    : tools ? t('processing.tools') : t('processing.viewDetails')
  return {
    active,
    failed,
    waiting: processing?.state === 'waiting_for_review',
    title,
    mutation: processingMutationDetail(processing),
    steps,
    count: tools && completed && !failed ? count : undefined,
    milestones,
  }
}
