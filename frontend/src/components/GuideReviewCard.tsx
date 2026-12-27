import { BookOpen, Check, Minus, Plus, ShieldCheck, Undo2 } from 'lucide-react'
import { useState } from 'react'
import type { GuideChange, GuideState } from '../api/guide'
import type { ChatGuideReviewState } from '../hooks/useChatGuideReview'
import { t } from '../i18n'

interface Props {
  change: GuideChange
  busy: boolean
  canApprove: boolean
  onDecide: (approve: boolean, remember: boolean) => void
  recipient?: GuideState | null
  children?: React.ReactNode
}

/** Owner review only. Never render ledger text as Markdown or HTML. */
export function GuideReviewCard({ change, canApprove, busy, onDecide, recipient, children }: Props) {
  const [remember, setRemember] = useState(false)
  const { action, before, after, deleted, created } = change
  const canShare = !!(recipient?.domain && recipient.model && recipient.model_id && !deleted && action !== 'clear')
  return <article className="guide-card" aria-label={t('guide.title')} aria-busy={busy}>
    <header className="guide-card__heading">
      <BookOpen size={19} aria-hidden="true" />
      <strong>{t(`guide.${action}`)}</strong>
      <span>{created ? t('guide.first') : t('guide.title')}</span>
    </header>
    <div className="guide-card__changes">
      {before && <div data-change="remove"><Minus size={16} aria-hidden="true" />
        <span><small>{t('mcpApproval.before')}</small><bdi>{before}</bdi></span></div>}
      {after && <div data-change="add"><Plus size={16} aria-hidden="true" />
        <span><small>{t('mcpApproval.after')}</small><bdi>{after}</bdi></span></div>}
    </div>
    <p className="guide-meta"><ShieldCheck size={16} aria-hidden="true" />
      <span>{t('guide.effect')} {deleted ? t('guide.deleted') : t('guide.readers')}</span></p>
    {action === 'clear' && <p className="guide-danger">{t('guide.clearWarning')}</p>}
    {children}
    {canShare && <label className="guide-check"><input type="checkbox" checked={remember} disabled={busy}
      onChange={event => setRemember(event.target.checked)} />
      <span>{t('guide.keep')} <bdi>{recipient!.model} · {recipient!.domain}</bdi>
        <small>{t('guide.echo')} {recipient?.remembered && t('guide.noCarry')}</small></span></label>}
    <div className="guide-card__actions">
      <button type="button" className={'workspace-button workspace-button--' + (action === 'clear' ? 'danger' : 'primary')}
        disabled={busy || !canApprove} onClick={() => onDecide(true, canShare && remember)}>
        <Check size={16} aria-hidden="true" />{t(action === 'clear' ? 'guide.confirmClear'
          : action === 'remove' ? 'guide.confirmRemove' : 'guide.save')}
      </button>
      <button type="button" className="workspace-button" disabled={busy} onClick={() => onDecide(false, false)}>
        {t(action === 'clear' || action === 'remove' ? 'conversation.cancel' : 'guide.skip')}
      </button>
    </div>
  </article>
}

export function ChatGuideReview({ state, data, canApprove, canShare, busy }: {
  state: ChatGuideReviewState
  data: GuideState | null
  canShare: boolean
  canApprove: boolean
  busy: boolean
}) {
  const { event, working, decide } = state
  if (!event) return null
  if (event.status === 'pending') {
    const review = event
    return <GuideReviewCard key={review.review_id + (data?.model_id ?? '')}
      change={review.guide} busy={working || busy || !data?.csrf_token} canApprove={canApprove && (review.guide.action !== 'clear' || !!review.diff)}
      recipient={canShare ? data : null}
      onDecide={(apply, remember) => void decide(apply ? 'approve' : 'discard', remember)}>
      {review.diff && <details className="guide-diff" open={review.guide.action === 'clear'}>
        <summary>{t('mcpApproval.fullDiff')}</summary><pre>{review.diff}</pre>
      </details>}
    </GuideReviewCard>
  }
  return <div className="guide-result" role="status">
    <BookOpen size={16} aria-hidden="true" />
    {t(`guide.${event.status}`)}
    {event.status === 'applied' && event.grantFailed && <span>{t('guide.grantFailed')}</span>}
    {event.status === 'applied' && event.undoable &&
      <button type="button" className="model-link" disabled={working || busy || !data?.csrf_token || !canApprove}
        onClick={() => void decide('undo')}><Undo2 size={15} aria-hidden="true" />{t('guide.undo')}</button>}
  </div>
}
