import type { ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { SidebarView } from '../src/components/Sidebar'

function renderSidebar(props: Partial<ComponentProps<typeof SidebarView>>) {
  return renderToStaticMarkup(
    <SidebarView
      page="playground" connections canCreate canReadHistory
      collapsed={false} onToggle={vi.fn()}
      onNavigate={vi.fn()} onSignOut={vi.fn()}
      activeId={null} onNew={vi.fn()} onSelect={vi.fn()} loading={false}
      conversations={[{ id: 'one/2', name: 'Trip', tag: '#trip', pending_action_count: 2, account_whitelist: null, created_at: '2026-01-01' }]}
      {...props}
    />,
  )
}

describe('sidebar selection', () => {
  it('marks only the new conversation button as current for a draft', () => {
    const html = renderSidebar({ draftActive: true })
    expect(html).toMatch(/<button[^>]*aria-current="page"/)
    expect(html.match(/aria-current="page"/g)).toHaveLength(1)
  })

  it('moves the current page marker to the selected conversation and keeps tag and pending count', () => {
    const html = renderSidebar({ activeId: 'one/2' })
    expect(html).not.toMatch(/<button[^>]*aria-current/)
    expect(html).toMatch(/<a[^>]*href="\/conversations\/one%2F2"[^>]*aria-current="page"/)
    expect(html).toContain('Trip')
    expect(html).toContain('#trip')
    expect(html).toMatch(/sidebar__item__badge[^>]*>2</)
  })

  it('does not assume a missing conversation means an active draft', () => {
    expect(renderSidebar({})).not.toContain('aria-current')
  })

  it('allows creation with empty history and reading without creation', () => {
    const empty = renderSidebar({ conversations: [] })
    expect(empty).toContain('No conversations yet')
    expect(empty).toContain('New conversation')
    const readOnly = renderSidebar({ canCreate: false })
    expect(readOnly).toContain('Trip')
    expect(readOnly).not.toContain('New conversation')
  })
})
