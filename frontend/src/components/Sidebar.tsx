import { Plus } from 'lucide-react'
import type { Conversation } from '../api/contracts/chat'
import { isPendingConversationTitle } from '../api/conversations'
import { t } from '../i18n'

interface Props {
  activeId: string | null
  draftActive?: boolean
  onSelect: (conv: Conversation) => void
  onNew: () => void
  sidebarOpen: boolean
  onClose: () => void
  conversations: Conversation[]
  loading: boolean
}

export function SidebarView({
  activeId, draftActive, onSelect, onNew, sidebarOpen, onClose, conversations, loading,
}: Props) {
  return (
    <nav className={`sidebar ${sidebarOpen ? 'sidebar--open' : ''}`}>
      <button
        className="sidebar__add"
        aria-current={draftActive ? 'page' : undefined}
        onClick={() => { onNew(); onClose() }}
      >
        <Plus size={16} />
        {t('nav.newConversation')}
      </button>
      <div className="sidebar__list">
        {loading ? (
          <p className="sidebar__muted">{t('app.loading')}</p>
        ) : conversations.length === 0 ? (
          <p className="sidebar__muted">{t('nav.noConversations')}</p>
        ) : (
          conversations.map((conv) => (
            <div
              key={conv.id}
              aria-current={conv.id === activeId ? 'page' : undefined}
              className={`sidebar__item ${conv.id === activeId ? 'sidebar__item--active' : ''}`}
              onClick={() => { onSelect(conv); onClose() }}
            >
              <div className="sidebar__item__main">
                <span className="sidebar__item__name">
                  {isPendingConversationTitle(conv) ? t('conversation.title.generating') : conv.name}
                </span>
                {conv.tag && <span className="sidebar__item__tag">{conv.tag}</span>}
              </div>
              {Number(conv.pending_action_count ?? 0) > 0 && (
                <span
                  className="sidebar__item__badge"
                  title={t('conversation.pendingReviewCount', { count: conv.pending_action_count ?? 0 })}
                  aria-label={t('conversation.pendingReviewCount', { count: conv.pending_action_count ?? 0 })}
                >
                  {conv.pending_action_count}
                </span>
              )}
            </div>
          ))
        )}
      </div>
    </nav>
  )
}
