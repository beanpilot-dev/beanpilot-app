import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { SidebarView } from '../src/components/Sidebar'

function renderSidebar(activeId: string | null, draftActive: boolean) {
  return renderToStaticMarkup(
    <SidebarView
      activeId={activeId}
      draftActive={draftActive}
      conversations={[{ id: 'one', name: 'Trip', tag: null, account_whitelist: null, created_at: '2026-01-01' }]}
      loading={false}
      sidebarOpen
      onNew={vi.fn()}
      onClose={vi.fn()}
      onSelect={vi.fn()}
    />,
  )
}

describe('sidebar selection', () => {
  it('marks only the new conversation button as current for a draft', () => {
    const html = renderSidebar(null, true)
    expect(html).toMatch(/<button[^>]*aria-current="page"/)
    expect(html).not.toContain('sidebar__item--active')
  })

  it('moves the current page marker to the selected conversation', () => {
    const html = renderSidebar('one', false)
    expect(html).not.toMatch(/<button[^>]*aria-current/)
    expect(html).toMatch(/<div[^>]*aria-current="page"/)
    expect(html).toContain('sidebar__item--active')
  })

  it('does not assume a missing conversation means an active draft', () => {
    expect(renderSidebar(null, false)).not.toContain('aria-current')
  })
})
