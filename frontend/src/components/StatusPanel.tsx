import { RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { ConversationStats } from '../api/contracts/chat'
import { getConversationStats } from '../api/conversations'
import type { Conversation } from '../api/contracts/chat'
import { t } from '../i18n'

interface Props {
  conversation: Conversation
}

export function StatusPanel({ conversation }: Props) {
  const [stats, setStats] = useState<ConversationStats | null>(null)
  const [loading, setLoading] = useState(false)

  const fetchStats = async () => {
    setLoading(true)
    try {
      setStats(await getConversationStats(conversation.id))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { fetchStats() }, [conversation.id])

  return (
    <div className="status-panel">
      <div className="status-panel__header">
        <span className="status-panel__title">{t('nav.conversations')}</span>
        <button className="icon-btn" onClick={fetchStats} disabled={loading} title={t('status.refresh')}>
          <RefreshCw size={14} className={loading ? 'spin' : ''} />
        </button>
      </div>

      <div className="status-panel__section">
        <p className="status-panel__name">{conversation.name}</p>
        {conversation.tag && (
          <span className="status-panel__tag">{conversation.tag}</span>
        )}
        {conversation.account_whitelist && (
          <div className="status-panel__whitelist">
            <p className="status-panel__label">{t('conversation.allowedAccounts')}</p>
            {conversation.account_whitelist.map((a) => (
              <span key={a} className="status-panel__scope-item">{a}</span>
            ))}
          </div>
        )}
      </div>

      <div className="status-panel__section">
        <p className="status-panel__label">{t('conversation.spendingByCategory')}</p>
        {!conversation.tag ? (
          <p className="status-panel__muted">{t('conversation.noTag')}</p>
        ) : stats?.error ? (
          <p className="status-panel__muted">{t('error.couldNotLoad', { message: stats.error })}</p>
        ) : stats && stats.spending.length === 0 ? (
          <p className="status-panel__muted">{t('diff.noChangesYet')}</p>
        ) : (
          <ul className="status-panel__spending">
            {stats?.spending.map((row) => (
              <li key={row.account} className="status-panel__spending-row">
                <span className="status-panel__account">{row.account}</span>
                <span className="status-panel__amount">{row.total}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
