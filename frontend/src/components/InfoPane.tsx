import { ArrowLeft, BookOpen, ChartNoAxesCombined, ClipboardCheck, Clock, Cloud, Layers, PanelRightClose, RefreshCw, Tag, TriangleAlert } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { Conversation, ConversationBlock, ConversationStats } from '../api/contracts/chat'
import { getConversationStats } from '../api/conversations'
import { isPublishing, type Publication } from '../hooks/chat-publications'
import { summarizeConversationActions } from '../lib/conversation-action-summary'
import { t } from '../i18n'
import { publicationText, reviewLabel } from './TimelineEntry'

interface Props {
  conversation: Conversation | null
  ledgerName?: string
  recipient?: { model: string; domain: string } | null
  reviewIds?: string[]
  publications?: Publication[]
  pendingProposalCount?: number
  isStreaming?: boolean
  messages?: Array<{ blocks?: ConversationBlock[] }>
  mobile?: boolean
  onReview?: (workflowId?: string) => void
  onClose?: () => void
}

export function InfoPane({
  conversation, ledgerName, recipient, reviewIds = [], publications = [], pendingProposalCount = 0,
  isStreaming = false, messages = [], mobile, onClose, onReview,
}: Props) {
  const [stats, setStats] = useState<ConversationStats | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const generation = useRef(0)
  const actions = summarizeConversationActions(messages)
  const hasPendingProposal = reviewIds.length > 0
  // A decision awaiting verification takes precedence over ongoing work
  // and older receipts. Keep independent active reviews reachable as well.
  const ordered = [...publications].sort((a, b) => Number(isPublishing(a)) - Number(isPublishing(b)))
  const workflowIds = [...reviewIds, ...ordered.map(item => item.workflow_id)]
  const id = conversation?.id
  const fetchStats = async () => {
    if (!id) return
    const current = ++generation.current
    setLoading(true)
    setFailed(false)
    try {
      const next = await getConversationStats(id)
      if (current !== generation.current) return
      if (next.error || next.conversation?.id !== id) throw new Error()
      setStats(next)
    } catch {
      if (current === generation.current) {
        setStats(null)
        setFailed(true)
      }
    } finally {
      if (current === generation.current) setLoading(false)
    }
  }

  useEffect(() => {
    void fetchStats()
    return () => { generation.current++ }
  }, [id, actions.applied])

  const resolvedLabel = actions.latestState === 'failed' ? t('conversation.changeNotCommitted')
    : actions.latestState === 'discarded' ? t('conversation.changeDiscarded')
      : actions.latestState === 'superseded' ? t('conversation.changeSuperseded')
        : actions.latestState === 'expired' ? t('conversation.changeExpired')
          : actions.latestState === 'applied' ? t('conversation.changesCommitted', { count: actions.applied }) : null
  const state = hasPendingProposal
    ? pendingProposalCount > 1 ? t('agent.changeSetReady', { count: pendingProposalCount }) : t('approvals.pending')
    : isStreaming ? t('status.processing') : resolvedLabel ?? t('conversation.previewOnly')
  const spending = stats?.conversation.id === id ? stats?.spending : null

  return (
    <aside className="info-pane" id="infoPane" aria-labelledby="info-pane-heading">
      {mobile && <button className="model-link" type="button" onClick={onClose}>
        <ArrowLeft size={16} aria-hidden="true" />{t('approvals.returnConversation')}
      </button>}
      <div className="info-pane__header">
        <h2 id="info-pane-heading">{t('conversation.summary')}</h2>
        {conversation && <button type="button" className="icon-btn" onClick={fetchStats} disabled={loading}
          title={t('status.refresh')} aria-label={t('status.refresh')}>
          <RefreshCw size={17} aria-hidden="true" className={loading ? 'spin' : ''} />
        </button>}
        {!mobile && <button type="button" className="icon-btn" onClick={onClose}
          title={t('app.unpinInfoPane')} aria-label={t('app.unpinInfoPane')}>
          <PanelRightClose size={17} aria-hidden="true" />
        </button>}
      </div>
      {ledgerName && <div className="info-block">
        <BookOpen size={19} aria-hidden="true" /><strong>{ledgerName}</strong>
      </div>}
      {conversation ? <>
        {ordered.map(item => {
          const publishing = isPublishing(item)
          const Icon = publishing ? Clock : TriangleAlert
          const workflow = item.workflow_id
          const reference = reviewLabel(workflow, workflowIds)
          return <div key={workflow} className="info-block">
            <Icon size={18} aria-hidden="true" />
            <div role="status">
              <strong>{item.state === 'unknown' ? t('approvals.unverified') : t(`approvals.${item.state}`)}</strong>
              <code>{reference}</code>
              {!publishing && <small>{publicationText(item.state)}</small>}
            </div>
            <button type="button" className="model-link" data-review-target={workflow}
              aria-label={t('approvals.details') + ' ' + reference}
              onClick={() => onReview?.(workflow)}>{t('approvals.details')}</button>
          </div>
        })}
        {(hasPendingProposal || !ordered.length) && <div className="info-block">
          <ClipboardCheck size={18} aria-hidden="true" />
          <div>
            <strong>{state}</strong>
            {hasPendingProposal ? <small>{t('commit.status')}</small>
              : actions.totalResolved > 0 && <small>{t('conversation.resolvedActions', { count: actions.totalResolved })}</small>}
          </div>
          {hasPendingProposal && <button className="model-link" type="button" onClick={() => onReview?.()}>{t('approvals.review')}</button>}
        </div>}
        <div className="info-block">
          <Tag size={18} aria-hidden="true" />
          <div><strong>{conversation.name}</strong>
            {conversation.tag ? <code>{conversation.tag}</code> : <small>{t('conversation.noTag')}</small>}
          </div>
        </div>
        {!!conversation.account_whitelist?.length && <div className="info-block">
          <Layers size={18} aria-hidden="true" />
          <div><strong>{t('conversation.allowedAccounts')}</strong>
            {conversation.account_whitelist.map(account => <code key={account}>{account}</code>)}
            <small>{t('conversation.otherAccountsPermission')}</small>
          </div>
        </div>}
        <div className="info-block" aria-busy={loading}>
          <ChartNoAxesCombined size={18} aria-hidden="true" />
          <div><strong>{t('conversation.spendingByCategory')}</strong>
            {failed ? <small role="alert">{t('chat.statsFailed')}</small>
              : spending?.length ? <>
                <small>{t('conversation.expenseCategories', { count: spending.length })}</small>
                {spending.map((row, index) => <div key={index} className="txn-row">
                  <code>{row.account}</code><span>{row.total}</span>
                </div>)}
              </> : <small>{loading ? t('app.loading') : t('conversation.noTaggedSpending')}</small>}
          </div>
        </div>
      </> : <div className="info-pane__empty">{t('conversation.awaitingFirstMessage')}</div>}
      {recipient && <div className="info-block">
        <Cloud size={18} aria-hidden="true" />
        <div><strong>{t('chat.recipient')}</strong>
          <small>{recipient.model}</small><code>{recipient.domain}</code>
        </div>
      </div>}
    </aside>
  )
}
