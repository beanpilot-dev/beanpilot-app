import { BookOpen, Cable, ClipboardCheck, History, KeyRound, LayoutDashboard, LogOut, PanelLeftClose, PanelLeftOpen, SquarePen, X } from 'lucide-react'
import { useEffect, useRef, useState, type MouseEvent } from 'react'
import type { Conversation } from '../api/contracts/chat'
import { isPendingConversationTitle } from '../api/conversations'
import { conversationPath } from '../app-navigation'
import { t } from '../i18n'
import { appPath } from '../runtime'
import { Brand } from './Brand'
import { Dialog } from './Dialog'
import type { ApprovalIndicator } from '../hooks/useApprovalSummary'
import { ApprovalBadge, approvalLabel } from './ApprovalIndicator'

export const workspacePages = {
  overview: { path: '/', section: 'overview.pageMenuLabel', label: 'overview.navOverview', icon: LayoutDashboard },
  approvals: { path: '/approvals', section: 'overview.pageMenuLabel', label: 'approvals.title', icon: ClipboardCheck },
  guide: { path: '/ledger-guide', section: 'overview.pageMenuLabel', label: 'guide.title', icon: BookOpen },
  mcp: { path: '/mcp', section: 'nav.manage', label: 'mcpConnections.title', icon: Cable },
  models: { path: '/models', section: 'nav.manage', label: 'model.settings', icon: KeyRound },
} as const

interface HistoryProps {
  activeId: string | null
  onSelect: (conv: Conversation) => void
  conversations: Conversation[]
  loading: boolean
}

export interface SidebarProps extends HistoryProps {
  page: keyof typeof workspacePages | 'playground'
  connections: boolean
  guide?: boolean
  models?: boolean
  approvals?: ApprovalIndicator
  canCreate: boolean
  canReadHistory: boolean
  draftActive?: boolean
  onNavigate: (path: (typeof workspacePages)[keyof typeof workspacePages]['path']) => void
  onNew: () => void
  onSignOut: () => void
}

interface Props extends SidebarProps {
  collapsed: boolean
  onToggle: () => void
  onClose?: () => void
}

// Retain normal browser behavior for opening a conversation in another tab.
function follow(event: MouseEvent<HTMLAnchorElement>, action: () => void) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  action()
}

function ConversationHistory({ activeId, conversations, loading, onSelect }: HistoryProps) {
  const active = useRef<HTMLAnchorElement>(null)
  useEffect(() => {
    if (!active.current) return
    // A mobile drawer must finish opening before the selected row has a layout.
    const frame = requestAnimationFrame(() => active.current?.scrollIntoView({ block: 'nearest' }))
    return () => cancelAnimationFrame(frame)
  }, [activeId, loading, conversations.length])

  if (loading || conversations.length === 0) {
    return <p className="sidebar__muted">{loading ? t('app.loading') : t('nav.noConversationsYet')}</p>
  }
  return (
    <div className="sidebar__list">
      {conversations.map((conv) => {
        const name = isPendingConversationTitle(conv) ? t('conversation.title.generating') : conv.name
        const selected = conv.id === activeId
        const count = conv.pending_action_count ?? 0
        return (
          <a
            key={conv.id}
            ref={selected ? active : undefined}
            href={appPath(conversationPath(conv.id))}
            aria-current={selected ? 'page' : undefined}
            className="sidebar__item"
            onClick={(event) => follow(event, () => onSelect(conv))}
          >
            <span className="sidebar__item__name" title={name}>{name}</span>
            {conv.tag && <span className="sidebar__item__tag" title={conv.tag}>{conv.tag}</span>}
            {count > 0 && (
              <span className="sidebar__item__badge"
                title={t('conversation.pendingReviewCount', { count })}
                aria-label={t('conversation.pendingReviewCount', { count })}>
                {count}
              </span>
            )}
          </a>
        )
      })}
    </div>
  )
}

export function SidebarView({
  page, connections, guide, models, approvals, canCreate, canReadHistory, onNavigate, onSignOut,
  activeId, draftActive, onSelect, onNew, collapsed, onToggle, onClose, conversations, loading,
}: Props) {
  const [recentsOpen, setRecentsOpen] = useState(false)
  const recentsTrigger = useRef<HTMLButtonElement>(null)
  useEffect(() => { setRecentsOpen(false) }, [collapsed, canReadHistory, page, activeId, draftActive])

  const history = <ConversationHistory activeId={activeId} conversations={conversations} loading={loading}
    onSelect={(conversation) => { setRecentsOpen(false); onClose?.(); onSelect(conversation) }} />
  const toggleLabel = onClose ? t('nav.close') : collapsed ? t('app.pinSidebar') : t('app.unpinSidebar')
  const management = [...(connections ? [workspacePages.mcp] : []), ...(models ? [workspacePages.models] : [])]
  const workspace = [workspacePages.overview, ...(approvals ? [workspacePages.approvals] : []), ...(guide ? [workspacePages.guide] : [])]
  const Toggle = onClose ? X : collapsed ? PanelLeftOpen : PanelLeftClose

  return (
    <>
      <nav className={collapsed ? 'sidebar sidebar--collapsed' : 'sidebar'} aria-label={t('overview.navigation')}>
        <div className="sidebar__brand">
          <Brand />
          <button className="icon-btn" type="button" onClick={onClose ?? onToggle}
            title={toggleLabel} aria-label={toggleLabel} aria-expanded={onClose ? undefined : !collapsed}>
            <Toggle size={18} />
          </button>
        </div>
        <div className="sidebar__scroll">
          {[workspace, management].map(group => group.length > 0 && (
            <div className="sidebar__group" key={group[0].section}>
              <div className="sidebar__heading">{t(group[0].section)}</div>
              {group.map(({ path, label, icon: Icon }) => (
                <a key={path} className="sidebar__item" href={appPath(path)}
                  title={path === '/approvals' && approvals ? approvalLabel(approvals) : t(label)}
                  aria-label={path === '/approvals' && approvals ? approvalLabel(approvals) : t(label)}
                  aria-current={page !== 'playground' && workspacePages[page].path === path ? 'page' : undefined}
                  onClick={(event) => follow(event, () => { onClose?.(); onNavigate(path) })}>
                  <Icon size={18} aria-hidden="true" />
                  <span>{t(label)}</span>
                  {path === '/approvals' && approvals && <ApprovalBadge {...approvals} />}
                </a>
              ))}
            </div>
          ))}
          {(canCreate || canReadHistory) && (
            <div className="sidebar__conversations">
              {canCreate && (
                <button className="sidebar__item sidebar__add" type="button"
                  title={t('nav.newConversation')} aria-label={t('nav.newConversation')}
                  aria-current={draftActive ? 'page' : undefined} onClick={() => { onClose?.(); onNew() }}>
                  <SquarePen size={18} aria-hidden="true" />
                  <span>{t('nav.newConversation')}</span>
                </button>
              )}
              {canReadHistory && (collapsed ? (
                <button className="sidebar__item" type="button" ref={recentsTrigger} onClick={() => setRecentsOpen(true)}
                  title={t('nav.recents')} aria-label={t('nav.recents')} aria-haspopup="dialog" aria-expanded={recentsOpen}>
                  <History size={18} aria-hidden="true" />
                </button>
              ) : (
                <>
                  <div className="sidebar__heading">{t('nav.recents')}</div>
                  {history}
                </>
              ))}
            </div>
          )}
        </div>
        <button className="sidebar__item sidebar__signout" type="button"
          title={t('auth.signOut')} aria-label={t('auth.signOut')} onClick={() => { onClose?.(); onSignOut() }}>
          <LogOut size={18} aria-hidden="true" /><span>{t('auth.signOut')}</span>
        </button>
      </nav>
      {canReadHistory && collapsed && recentsOpen && (
        <Dialog className="sidebar-history" labelledBy="sidebar-history-title"
          onClose={() => setRecentsOpen(false)} restoreFocus={() => recentsTrigger.current?.focus()}>
          <div className="sidebar-history__header">
            <h2 id="sidebar-history-title">{t('nav.recents')}</h2>
            <button type="button" className="icon-btn" aria-label={t('nav.close')} onClick={() => setRecentsOpen(false)}>
              <X size={18} />
            </button>
          </div>
          {history}
        </Dialog>
      )}
    </>
  )
}
