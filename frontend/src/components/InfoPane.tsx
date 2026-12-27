import { RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { Conversation, ConversationBlock, ConversationStats } from '../api/contracts/chat'
import { getConversationStats } from '../api/conversations'
import { summarizeConversationActions } from '../lib/conversation-action-summary'
import { t } from '../i18n'

interface Props {
  conversation: Conversation
  hasPendingProposal?: boolean
  pendingProposalCount?: number
  isStreaming?: boolean
  messages?: Array<{ blocks?: ConversationBlock[] }>
}

export function InfoPane({ conversation, hasPendingProposal = false, pendingProposalCount = 0, isStreaming = false, messages = [] }: Props) {
  const [stats, setStats] = useState<ConversationStats | null>(null)
  const [loading, setLoading] = useState(false)

  const generation = useRef(0)
  const actionSummary = summarizeConversationActions(messages)
  const fetchStats = async () => {
    const current = ++generation.current
    setLoading(true)
    try {
      const next = await getConversationStats(conversation.id)
      if (current === generation.current) setStats(next)
    } catch {
      if (current === generation.current) setStats(null)
    } finally {
      if (current === generation.current) setLoading(false)
    }
  }

  useEffect(() => {
    setStats(null)
    void fetchStats()
    return () => { generation.current++ }
  }, [conversation.id, actionSummary.applied])

  const resolvedLabel = actionSummary.latestState === 'failed'
      ? t('conversation.changeNotCommitted')
      : actionSummary.latestState === 'discarded'
        ? t('conversation.changeDiscarded')
        : actionSummary.latestState === 'superseded'
          ? t('conversation.changeSuperseded')
          : actionSummary.latestState === 'expired'
            ? t('conversation.changeExpired')
            : actionSummary.latestState === 'applied'
              ? t('conversation.changesCommitted', { count: actionSummary.applied })
              : null

  return (
    <div className="info-pane__content">
      <section className="info-section info-section--state">
        <div className="info-section__label">{t('conversation.workflowState')}</div>
        <div className="workflow-state">
          <span className={`workflow-state__dot ${hasPendingProposal ? 'workflow-state__dot--warning' : isStreaming ? 'workflow-state__dot--info' : 'workflow-state__dot--success'}`} />
          <div>
            <strong>{hasPendingProposal && pendingProposalCount > 1 ? t('agent.changeSetReady', { count: pendingProposalCount }) : hasPendingProposal ? t('conversation.readyForReview') : isStreaming ? t('status.processing') : resolvedLabel ?? t('status.synced')}</strong>
            <span>{hasPendingProposal ? t('commit.status') : actionSummary.totalResolved > 0 ? t('conversation.resolvedActions', { count: actionSummary.totalResolved }) : t('conversation.previewOnly')}</span>
          </div>
        </div>
      </section>

      <div className="info-block">
        <div className="info-block__label">{t('conversation.total')}</div>
        <div className="info-block__value">
          {stats?.spending && stats.spending.length > 0 ? t('conversation.reviewCategoryTotals') : t('conversation.noTaggedSpending')}
        </div>
        <div className="info-block__sub">{t('conversation.expenseCategories', { count: stats?.spending?.length ?? 0 })}</div>
      </div>

      <div className="info-block">
        <div className="info-block__label">{t('nav.conversations')}</div>
        <div className="info-block__sub">
          {conversation.tag ? (
            <span className="code-data">{conversation.tag}</span>
          ) : <span className="text-muted">{t('conversation.noTag')}</span>}
        </div>
      </div>

      {conversation.account_whitelist && conversation.account_whitelist.length > 0 && (
        <div className="info-block">
          <div className="info-block__label">{t('conversation.allowedAccounts')}</div>
          <div className="acct-list">
            {conversation.account_whitelist.map((a) => (
              <div key={a} className="acct-list__item">
                <div className="acct-list__dot" />
                {a}
              </div>
            ))}
            <div className="acct-list__item text-muted">
              <div className="acct-list__dot acct-list__dot--locked" />
              {t('conversation.otherAccountsPermission')}
            </div>
          </div>
        </div>
      )}

      {stats?.spending && stats.spending.length > 0 && (
        <div className="info-block">
          <div className="info-block__label">{t('conversation.spendingByCategory')}</div>
          {stats.spending.map((row) => (
            <div key={row.account} className="txn-row">
              <span className="txn-row__account">
                {row.account}
              </span>
              <span className="txn-row__amount">{row.total}</span>
            </div>
          ))}
        </div>
      )}

      <div className="info-pane__actions">
        <button className="icon-btn" onClick={fetchStats} disabled={loading} title={t('status.refresh')}>
          <RefreshCw size={14} className={loading ? 'spin' : ''} />
        </button>
      </div>
    </div>
  )
}
