import { BookOpen, Check, ChevronDown, Minus, Plus, ShieldCheck, Undo2 } from 'lucide-react'
import { useState } from 'react'
import type { GuideChange, GuideState } from '../api/guide'
import type { ChatGuideReviewState } from '../hooks/useChatGuideReview'
import { t } from '../i18n'

interface Props {
  change: GuideChange
  busy: boolean
  canApprove: boolean
  onDecide: (approve: boolean) => void
  children?: React.ReactNode
}

/** Owner review only. Never render ledger text as Markdown or HTML. */
export function GuideReviewCard({ change, canApprove, busy, onDecide, children }: Props) {
  const { action, deleted, created } = change
  return <article className="guide-card" aria-label={t('guide.title')} aria-busy={busy}>
    <header className="guide-card__heading">
      <BookOpen size={19} aria-hidden="true" />
      <strong>{t(`guide.${action}`)}</strong>
      <span>{created ? t('guide.first') : t('guide.title')}</span>
    </header>
    <GuideChanges change={change} />
    <p className="guide-meta"><ShieldCheck size={16} aria-hidden="true" />
      <span>{t('guide.effect')} {deleted ? t('guide.deleted') : t('guide.readers')}</span></p>
    {action === 'clear' && <p className="guide-danger">{t('guide.clearWarning')}</p>}
    {children}
    <div className="guide-card__actions">
      <button type="button" className={'workspace-button workspace-button--' + (action === 'clear' ? 'danger' : 'primary')}
        disabled={busy || !canApprove} onClick={() => onDecide(true)}>
        <Check size={16} aria-hidden="true" />{t(action === 'clear' ? 'guide.confirmClear'
          : action === 'remove' ? 'guide.confirmRemove' : 'guide.save')}
      </button>
      <button type="button" className="workspace-button" disabled={busy} onClick={() => onDecide(false)}>
        {t(action === 'clear' || action === 'remove' ? 'conversation.cancel' : 'guide.skip')}
      </button>
    </div>
  </article>
}

function GuideChanges({ change: { before, after } }: { change: GuideChange }) {
  return (
    <div className="guide-card__changes">
      {before && <div data-change="remove"><Minus size={16} aria-hidden="true" />
        <span><small>{t('mcpApproval.before')}</small><bdi>{before}</bdi></span></div>}
      {after && <div data-change="add"><Plus size={16} aria-hidden="true" />
        <span><small>{t('mcpApproval.after')}</small><bdi>{after}</bdi></span></div>}
    </div>
  )
}

export function ChatGuideReview({ state, data, canApprove, busy }: {
  state: ChatGuideReviewState
  data: GuideState | null
  canApprove: boolean
  busy: boolean
}) {
  const { event, working, decide } = state
  const [expanded, setExpanded] = useState(false)
  const disabled = working || busy || !data?.csrf_token
  if (!event) return null
  if (event.status === 'pending') {
    return <GuideReviewCard key={event.review_id}
      change={event.guide} busy={disabled} canApprove={canApprove && (event.guide.action !== 'clear' || !!event.diff)}
      onDecide={apply => void decide(apply ? 'approve' : 'discard')}>
      {event.diff && <details className="guide-diff" open={event.guide.action === 'clear'}>
        <summary>{t('mcpApproval.fullDiff')}</summary><pre>{event.diff}</pre>
      </details>}
    </GuideReviewCard>
  }
  if (event.status === 'applied') {
    return <div className="guide-receipt">
      <div className="guide-result" role="status">
        <button className="guide-summary" type="button" aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}>
          <Check size={16} aria-hidden="true" />{t('guide.applied')}<ChevronDown size={14} aria-hidden="true" />
        </button>
        {event.guide.action !== 'clear' && <button className="model-link" type="button" disabled={disabled || !canApprove}
          onClick={() => void decide('undo')}><Undo2 size={14} aria-hidden="true" />{t('guide.undoNow')}</button>}
      </div>
      {expanded && <GuideChanges change={event.guide} />}
    </div>
  }
  return <div className="guide-result" role="status">
    <BookOpen size={16} aria-hidden="true" />{t(`guide.${event.status}`)}
  </div>
}
