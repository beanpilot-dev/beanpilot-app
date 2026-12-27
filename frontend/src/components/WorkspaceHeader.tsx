import {
  ChevronDown,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
} from 'lucide-react'
import { FocusEvent, KeyboardEvent, MouseEvent, useRef } from 'react'
import { t } from '../i18n'
import { Brand } from './Brand'

type WorkspacePage = 'overview' | 'playground' | 'mcp'

interface Props {
  page: WorkspacePage
  standalone?: boolean
  connections?: boolean
  onNavigate: (path: '/' | '/playground') => void
  onSignOut: () => void
  conversationTitle?: string
  conversationTag?: string | null
  sidebarPinned?: boolean
  onSidebarPinnedChange?: (pinned: boolean) => void
  showContextInspector?: boolean
  infoPanePinned?: boolean
  onInfoPanePinnedChange?: (pinned: boolean) => void
  onMenuClick?: () => void
}

export function WorkspaceHeader({
  page,
  standalone = false,
  connections = false,
  onNavigate,
  onSignOut,
  conversationTitle,
  conversationTag,
  sidebarPinned,
  onSidebarPinnedChange,
  showContextInspector = false,
  infoPanePinned,
  onInfoPanePinnedChange,
  onMenuClick,
}: Props) {
  const switcherRef = useRef<HTMLDetailsElement>(null)
  const closeAndNavigate = (event: MouseEvent<HTMLButtonElement>, path: '/' | '/playground') => {
    event.preventDefault()
    if (switcherRef.current) switcherRef.current.open = false
    onNavigate(path)
  }
  const closeOnBlur = (event: FocusEvent<HTMLDetailsElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) event.currentTarget.open = false
  }
  const closeOnEscape = (event: KeyboardEvent<HTMLDetailsElement>) => {
    if (event.key !== 'Escape' || !switcherRef.current?.open) return
    switcherRef.current.open = false
    switcherRef.current.querySelector('summary')?.focus()
  }

  return (
    <header className="topbar">
      {onMenuClick && (
        <button className="icon-btn topbar__menu-btn" type="button" onClick={onMenuClick} title={t('app.menu')} aria-label={t('app.menu')}>
          <Menu size={20} />
        </button>
      )}
      <div className="topbar__brand"><Brand>{!standalone && <span className="topbar__beta-badge">{t('app.betaBadge')}</span>}</Brand></div>
      <details className="page-switcher" ref={switcherRef} onBlur={closeOnBlur} onKeyDown={closeOnEscape}>
        <summary className="page-switcher__trigger" aria-label={t('overview.navigation')}>
          {page === 'overview' ? t('overview.navOverview') : page === 'mcp' ? t('mcpConnections.title') : t('overview.navPlayground')}
          <ChevronDown size={15} aria-hidden="true" />
        </summary>
        <nav className="page-switcher__menu" aria-label={t('overview.navigation')}>
          <p className="page-switcher__label">{t('overview.pageMenuLabel')}</p>
          <button
            className="page-switcher__item"
            type="button"
            aria-current={page === 'overview' ? 'page' : undefined}
            onClick={(event) => closeAndNavigate(event, '/')}
          >
            <span><strong>{t('overview.navOverview')}</strong><small>{t('overview.pageOverviewDescription')}</small></span>
            {page === 'overview' && <span className="page-switcher__check" aria-hidden="true">✓</span>}
          </button>
          {connections && <a className="page-switcher__item" href="/mcp" aria-current={page === 'mcp' ? 'page' : undefined}>
            <span><strong>{t('mcpConnections.title')}</strong><small>{t('mcpConnections.navigation')}</small></span>
            {page === 'mcp' && <span className="page-switcher__check" aria-hidden="true">✓</span>}
          </a>}
          {!standalone && <button
            className="page-switcher__item"
            type="button"
            aria-current={page === 'playground' ? 'page' : undefined}
            onClick={(event) => closeAndNavigate(event, '/playground')}
          >
            <span><strong>{t('overview.navPlayground')}</strong><small>{t('overview.pagePlaygroundDescription')}</small></span>
            {page === 'playground' && <span className="page-switcher__check" aria-hidden="true">✓</span>}
          </button>}
        </nav>
      </details>
      {conversationTitle ? (
        <span className="topbar__title" title={conversationTitle}>{conversationTitle}</span>
      ) : <span className="topbar__spacer" />}
      {conversationTag && <span className="topbar__tag">{conversationTag}</span>}
      {sidebarPinned !== undefined && onSidebarPinnedChange && (
        <button
          className="icon-btn topbar__panel-pin topbar__panel-pin--left"
          type="button"
          onClick={() => onSidebarPinnedChange(!sidebarPinned)}
          title={sidebarPinned ? t('app.unpinSidebar') : t('app.pinSidebar')}
          aria-label={sidebarPinned ? t('app.unpinSidebar') : t('app.pinSidebar')}
          aria-pressed={sidebarPinned}
        >
          {sidebarPinned ? <PanelLeftClose size={17} /> : <PanelLeftOpen size={17} />}
        </button>
      )}
      {showContextInspector && infoPanePinned !== undefined && onInfoPanePinnedChange && (
        <button
          className="icon-btn topbar__panel-pin topbar__panel-pin--right"
          type="button"
          onClick={() => onInfoPanePinnedChange(!infoPanePinned)}
          title={infoPanePinned ? t('app.unpinInfoPane') : t('app.pinInfoPane')}
          aria-label={infoPanePinned ? t('app.unpinInfoPane') : t('app.pinInfoPane')}
          aria-pressed={infoPanePinned}
        >
          {infoPanePinned ? <PanelRightClose size={17} /> : <PanelRightOpen size={17} />}
        </button>
      )}
      <button className="icon-btn topbar__signout" type="button" title={t('auth.signOut')} aria-label={t('auth.signOut')} onClick={onSignOut}>
        <LogOut size={16} />
      </button>
    </header>
  )
}
