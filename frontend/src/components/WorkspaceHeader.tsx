import { ChevronRight, ClipboardCheck, Menu, PanelRightClose, PanelRightOpen } from 'lucide-react'
import type { Ref } from 'react'
import type { ContextPanel } from './ContextPanel'
import { t } from '../i18n'
import { workspacePages } from './Sidebar'
import type { ApprovalIndicator } from '../hooks/useApprovalSummary'
import { ApprovalBadge, approvalLabel } from './ApprovalIndicator'

export interface WorkspaceHeaderProps {
  page: keyof typeof workspacePages | 'playground'
  contextPanel?: ContextPanel
  approvals?: ApprovalIndicator
  conversationTitle?: string
  conversationTag?: string | null
  showContextInspector?: boolean
  infoPanePinned?: boolean
  onInfoPanePinnedChange?: (pinned: boolean) => void
}

interface Props extends WorkspaceHeaderProps {
  onNavigate?: (path: '/approvals') => void
  onOpenMenu?: () => void
  menuOpen: boolean
  menuRef: Ref<HTMLButtonElement>
}

export function WorkspaceHeader({
  page, contextPanel, approvals, onNavigate, conversationTitle, conversationTag, showContextInspector,
  infoPanePinned, onInfoPanePinnedChange, onOpenMenu, menuOpen, menuRef,
}: Props) {
  const section = page === 'playground' ? t('nav.conversations') : t(workspacePages[page].section)
  const title = page === 'playground' ? conversationTitle || t('nav.newConversation') : t(workspacePages[page].label)
  return (
    <header className="topbar">
      {onOpenMenu && (
        <button ref={menuRef} className="icon-btn" type="button" onClick={onOpenMenu}
          title={t('app.menu')} aria-label={t('app.menu')} aria-haspopup="dialog" aria-expanded={menuOpen}>
          <Menu size={20} />
        </button>
      )}
      <span className="topbar__section">{section}<ChevronRight size={14} aria-hidden="true" /></span>
      <span className="topbar__title" title={title}>{title}</span>
      {page === 'playground' && conversationTag && <span className="topbar__tag">{conversationTag}</span>}
      {onOpenMenu && page === 'playground' && showContextInspector && contextPanel &&
        <button ref={contextPanel.trigger} className="icon-btn" type="button" onClick={() => contextPanel.setOpen(true)}
          title={t('conversation.openSummary')} aria-label={t('conversation.openSummary')}
          aria-haspopup="dialog" aria-expanded={contextPanel.open}>
          <PanelRightOpen size={18} aria-hidden="true" />
        </button>}
      {onOpenMenu && onNavigate && approvals && page !== 'approvals' &&
        <button className="icon-btn topbar__approvals" type="button" onClick={() => onNavigate('/approvals')}
          title={approvalLabel(approvals)} aria-label={approvalLabel(approvals)}>
          <ClipboardCheck size={18} aria-hidden="true" />
          <ApprovalBadge {...approvals} />
        </button>}
      {!onOpenMenu && page === 'playground' && showContextInspector && infoPanePinned !== undefined && onInfoPanePinnedChange && (
        <button
          ref={contextPanel?.trigger}
          className="icon-btn topbar__panel-pin"
          type="button"
          onClick={() => onInfoPanePinnedChange(!infoPanePinned)}
          title={infoPanePinned ? t('app.unpinInfoPane') : t('app.pinInfoPane')}
          aria-label={infoPanePinned ? t('app.unpinInfoPane') : t('app.pinInfoPane')}
          aria-pressed={infoPanePinned}
        >
          {infoPanePinned ? <PanelRightClose size={17} /> : <PanelRightOpen size={17} />}
        </button>
      )}
    </header>
  )
}
