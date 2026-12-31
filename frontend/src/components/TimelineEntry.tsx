import { memo, useContext, useId } from 'react'
import { ArrowUpRight, Check, ChevronRight, LoaderCircle } from 'lucide-react'
import type { Message } from '../hooks/chat-state'
import type { Publication } from '../hooks/chat-publications'
import { isExecutablePendingAction, pendingActionFromBlock } from '../hooks/chat-utils'
import { t } from '../i18n'
import { ProcessingTrace } from './timeline/ProcessingTrace'
import { TimelineMessage } from './timeline/TimelineMessage'
import { OpenApproval } from './timeline/ReviewLink'
export { OpenApproval } from './timeline/ReviewLink'

interface Props {
  message: Message
}

export function publicationText(state: Publication['state']) {
  if (state === 'unknown') return t('approvals.lostConnection')
  if (state === 'reconciliation_required') return t('mcpApproval.reconciliation_requiredBody')
  return t(`approvals.${state}`)
}

// A transient status belongs to the workflow, never to the user/assistant
// transcript. The user's decision and server receipt render independently.
export function PublicationNotices({ items, refresh }: { items: Publication[]; refresh: (id: string) => void }) {
  const reviews = useContext(OpenApproval)
  const ids = [...(reviews?.ids ?? []), ...items.map(item => item.workflow_id)]
  return <>{items.map(({ workflow_id: id, state }) => (
    <div key={id} role="status" className="inline-review" data-publication-state={state} data-review-id={id} tabIndex={-1}>
      <code>{reviewLabel(id, ids)}</code>
      <span>{publicationText(state)}</span>
      {(state === 'unknown' || state === 'reconciliation_required') &&
        <button type="button" className="link inline-review__select" onClick={() => refresh(id)}>{t('approvals.refresh')}</button>}
      {reviews?.open && <button className="link approval-link" type="button" onClick={() => reviews.open?.(id)}>
        {t('approvals.details')} <ChevronRight size={14} aria-hidden="true" />
      </button>}
    </div>
  ))}</>
}

// Keep the full workflow identity for navigation and submission. Only the
// visible reference can be shortened, and it must remain unambiguous.
export function reviewLabel(id: string, ids: string[]) {
  const suffix = id.slice(-7)
  return '#' + (ids.some(other => other !== id && other.endsWith(suffix)) ? id : suffix)
}

function commitButtonLabel(count: number, actionType: string | null): string {
  if (count > 1) return t('commit.confirmGroup', { count })
  if (actionType === 'change_set') return t('commit.confirmThis')
  const normalized = (actionType ?? '').toLowerCase()
  if (normalized.includes('close') && normalized.includes('account')) return t('commit.closeAccount')
  if (normalized.includes('open') || normalized.includes('account')) return t('commit.openAccount')
  if (normalized.includes('delete')) return t('commit.deleteTransaction')
  if (normalized.includes('transaction') || normalized.includes('commit')) return t('commit.commitTransaction')
  return t('commit.commitChange')
}

function ApprovalButtons({ message, id }: { message: Message; id: string }) {
  const reviews = useContext(OpenApproval)
  const description = useId()
  const decision = reviews?.decision
  if (message.processing?.state === 'applying_changes') {
    return <span role="status"><LoaderCircle size={16} className="spin" aria-hidden="true" />{t('approvals.publishing')}</span>
  }
  // Require the very message chosen by useChat. A repeated workflow reference
  // elsewhere in the transcript cannot acquire the selected review's buttons.
  if (!decision || decision.message !== message || id !== reviews?.selected || !reviews.ids.includes(id)) {
    return <span>{t('agent.confirmWillCommit')}</span>
  }
  const count = message.pendingActions?.length || 1
  const disabled = decision.disabled || reviews.busy
  return <div className="review-composer__actions">
    <span id={description} className="visually-hidden">
      {reviewLabel(id, reviews.ids)} · {t('agent.confirmWillCommit')}
    </span>
    <button className="inline-review__reject" type="button" disabled={disabled}
      onClick={decision.discard} aria-describedby={description}>
      {t('chat.reject')}
    </button>
    <button className="workspace-button workspace-button--primary review-composer__commit" type="button"
      disabled={disabled} onClick={decision.commit} aria-describedby={description}>
      <Check size={16} aria-hidden="true" />
      {commitButtonLabel(count, message.pendingAction?.action_type ?? null)}
    </button>
  </div>
}

function ApprovalLink({ id, workflow, created }: { id: string; workflow?: string | null; created?: string | null }) {
  const reviews = useContext(OpenApproval)
  if (!reviews?.ids.includes(id)) return null
  const selected = reviews.selected === id
  const date = created && new Date(created)
  return <div className="inline-review" data-selected={selected}>
    {(!selected || reviews.ids.length > 1) && <>
      <code>{reviewLabel(id, reviews.ids)}</code>
      {selected
        ? <span>{t('approvals.selected')}</span>
        : reviews.select && <button className="inline-review__select" type="button" disabled={reviews.busy}
          onClick={() => reviews.select?.(id)}>{t('approvals.select')}</button>}
    </>}
    {workflow && reviews.open && <button className="link approval-link" type="button"
      disabled={reviews.busy} onClick={() => reviews.open?.(workflow)}>
      <ArrowUpRight size={16} aria-hidden="true" />{t('chat.approvals')}
    </button>}
    {date && Number.isFinite(date.getTime()) && <time dateTime={date.toISOString()} title={date.toLocaleString()}>
      {date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })}
    </time>}
  </div>
}

export const TimelineEntry = memo(function TimelineEntry({ message }: Props) {
  const action = message.pendingAction ?? message.pendingActions?.[0]
  const isPending = message.requireUserInput && !message.isStreaming && isExecutablePendingAction(action)
  const target = action?.workflow_id ?? action?.id
  const workflow = message.pendingAction?.workflow_id
    ?? message.blocks?.map(pendingActionFromBlock).find(action => action?.workflow_id)?.workflow_id
  const isError = message.role === 'agent'
    && (message.content.startsWith('Error: ') || message.content.startsWith('错误：'))
  const entryClass = ['tl-entry']
  if (message.role === 'user') entryClass.push('tl-entry--user')
  if (message.role === 'system') {
    entryClass.push(message.blocks?.some(block => block.type === 'ui_action')
      ? 'tl-entry--decision' : 'tl-entry--system')
  }
  if (isError) entryClass.push('tl-entry--error')
  if (isPending) entryClass.push('tl-entry--pending')

  return (
    <div className={entryClass.join(' ')} data-review-id={target ?? workflow ?? undefined} tabIndex={target || workflow ? -1 : undefined}>
      <div className="tl-entry__body">
        <ProcessingTrace message={message} />
        <TimelineMessage message={message}
          controls={target && (isPending || message.processing?.state === 'applying_changes')
            ? <ApprovalButtons message={message} id={target} /> : undefined} />
        {isPending && target && <ApprovalLink id={target} workflow={action.workflow_id} created={action.created_at} />}
      </div>
    </div>
  )
})

// Keep the DOM and message keys intact within each group. Memoizing individual
// entries alone still makes React reconcile thousands of children per frame.
const GROUP_SIZE = 64
const MessageGroup = memo(function MessageGroup({ rows }: { rows: Message[] }) {
  return <>{rows.map((message) => <TimelineEntry key={message.trace?.id ?? message.id} message={message} />)}</>
}, (a, b) => a.rows.length === b.rows.length && a.rows.every((row, i) => row === b.rows[i]))

export function TimelineMessages({ messages }: { messages: Message[] }) {
  const groups = []
  for (let start = 0; start < messages.length; start += GROUP_SIZE) {
    groups.push(<MessageGroup key={start} rows={messages.slice(start, start + GROUP_SIZE)} />)
  }
  return <>{groups}</>
}
