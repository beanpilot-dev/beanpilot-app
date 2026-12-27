import { useEffect, useRef, useState, type ReactNode } from 'react'
import { t } from '../i18n'
import { Dialog } from './Dialog'
import { SidebarView, type SidebarProps } from './Sidebar'
import { WorkspaceHeader, type WorkspaceHeaderProps } from './WorkspaceHeader'

interface Props extends WorkspaceHeaderProps, SidebarProps {
  children: ReactNode
  sidebarPinned: boolean
  onSidebarPinnedChange: (pinned: boolean) => void
}

function useScreen(query: string) {
  const [matches, setMatches] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.(query).matches)
  useEffect(() => {
    const media = window.matchMedia(query)
    const update = () => setMatches(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [query])
  return matches
}

export function WorkspaceShell({ children, sidebarPinned, onSidebarPinnedChange, ...props }: Props) {
  const mobile = useScreen('(max-width: 840px)')
  const tablet = useScreen('(min-width: 841px) and (max-width: 1050px)')
  const [drawer, setDrawer] = useState(false)
  const [tabletExpanded, setTabletExpanded] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const expanded = mobile || (tablet ? tabletExpanded : sidebarPinned)

  // Temporary drawer and tablet choices never overwrite the desktop preference.
  useEffect(() => { setDrawer(false) }, [mobile, props.page, props.activeId, props.draftActive])
  const close = () => setDrawer(false)
  const sidebar = <SidebarView
    {...props}
    activeId={props.page === 'playground' && !props.draftActive ? props.activeId : null}
    draftActive={props.page === 'playground' && props.draftActive}
    collapsed={!expanded}
    onToggle={() => tablet ? setTabletExpanded(!expanded) : onSidebarPinnedChange(!expanded)}
    onClose={mobile ? close : undefined}
  />

  return (
    <div className="app">
      {mobile ? drawer && (
        <Dialog className="sidebar-dialog" labelledBy="sidebar-dialog-title" onClose={close}
          restoreFocus={() => trigger.current?.focus()}>
          <span id="sidebar-dialog-title" className="visually-hidden">{t('overview.navigation')}</span>
          <div className="sidebar-dialog__backdrop" aria-hidden="true" onClick={close} />
          {sidebar}
        </Dialog>
      ) : sidebar}
      <div className="app__stage">
        <WorkspaceHeader {...props} menuRef={trigger} menuOpen={drawer}
          onOpenMenu={mobile ? () => setDrawer(true) : undefined}
          onNew={props.canCreate ? props.onNew : undefined} />
        <div className="app__body">{children}</div>
      </div>
    </div>
  )
}
