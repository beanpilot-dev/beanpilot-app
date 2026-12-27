import { ChevronRight, Menu, PanelRightClose, PanelRightOpen, SquarePen } from 'lucide-react'
import type { Ref } from 'react'
import { t } from '../i18n'
import { workspacePages } from './Sidebar'

export interface WorkspaceHeaderProps {
  page: keyof typeof workspacePages | 'playground'
  showBetaBadge?: boolean
  conversationTitle?: string
  conversationTag?: string | null
  showContextInspector?: boolean
  infoPanePinned?: boolean
  onInfoPanePinnedChange?: (pinned: boolean) => void
}

interface Props extends WorkspaceHeaderProps {
  onNew?: () => void
  onOpenMenu?: () => void
  menuOpen: boolean
  menuRef: Ref<HTMLButtonElement>
}

export function WorkspaceHeader({
  page, showBetaBadge, conversationTitle, conversationTag, showContextInspector,
  infoPanePinned, onInfoPanePinnedChange, onNew, onOpenMenu, menuOpen, menuRef,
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
      {showBetaBadge && <span className="topbar__beta-badge">{t('app.betaBadge')}</span>}
      {onOpenMenu && onNew && page === 'playground' && (
        <button className="icon-btn" type="button" onClick={onNew}
          title={t('nav.newConversation')} aria-label={t('nav.newConversation')}>
          <SquarePen size={18} />
        </button>
      )}
      {page === 'playground' && showContextInspector && infoPanePinned !== undefined && onInfoPanePinnedChange && (
        <button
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
