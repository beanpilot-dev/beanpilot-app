import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import { WorkspaceShell } from '../src/components/WorkspaceShell'

function renderShell(props: Partial<ComponentProps<typeof WorkspaceShell>> = {}) {
  return renderToStaticMarkup(
    <WorkspaceShell
      page="overview" connections canCreate canReadHistory
      onNavigate={vi.fn()} onSignOut={vi.fn()}
      sidebarPinned onSidebarPinnedChange={vi.fn()}
      activeId="trip" onSelect={vi.fn()} onNew={vi.fn()}
      conversations={[{ id: 'trip', name: 'Trip', tag: null, account_whitelist: null, created_at: '2026-01-01' }]}
      loading={false}
      {...props}
    >
      <div className="workspace-home">Workspace content</div>
    </WorkspaceShell>,
  )
}

afterEach(() => vi.unstubAllGlobals())

describe('shared workspace shell', () => {
  it('uses one navigation, keeps the current page clear and has no generic chat page', () => {
    const html = renderShell()
    expect(html).toContain('/beanpilot.svg')
    expect(html).toContain('alt="BeanPilot"')
    expect(html).not.toContain('Private beta')
    expect(html).toContain('aria-label="Sign out"')
    expect(html).toContain('aria-label="Collapse navigation"')
    expect(html.match(/<nav\b/g)).toHaveLength(1)
    expect(html.match(/aria-current="page"/g)).toHaveLength(1)
    expect(html).toMatch(/href="\/"[^>]*aria-current="page"/)
    expect(html).toContain('href="/mcp"')
    expect(html).toContain('href="/conversations/trip"')
    expect(html).not.toMatch(/page-switcher|href="\/playground"|Playground|Models|Approvals/)
  })

  it('groups models and connections without a duplicate navigation or generic chat item', () => {
    const html = renderShell({ page: 'models', models: true })
    expect(html.match(/>Manage</g)).toHaveLength(2) // sidebar and page breadcrumb
    expect(html).toMatch(/href="\/models"[^>]*aria-current="page"/)
    expect(html.match(/aria-current="page"/g)).toHaveLength(1)
    expect(html).not.toContain('href="/playground"')
    const onlyModels = renderShell({ models: true, connections: false, canReadHistory: false, canCreate: false })
    expect(onlyModels).toContain('href="/models"')
    expect(onlyModels).not.toMatch(/href="\/mcp"|New conversation|Recent conversations/)
  })

  it('opens the guide as its own workspace destination with or without connections and chat', () => {
    for (const connections of [false, true]) {
      const html = renderShell({ page: 'guide', guide: true, connections, canReadHistory: false, canCreate: false })
      expect(html).toMatch(/href="\/ledger-guide"[^>]*aria-current="page"/)
      expect(html.match(/aria-current="page"/g)).toHaveLength(1)
      expect(html).toMatch(/class="topbar__section">Workspace.*class="topbar__title"[^>]*>Ledger guide</)
      expect(html.indexOf('href="/ledger-guide"')).toBeGreaterThan(html.indexOf('href="/"'))
      expect(html.includes('href="/mcp"')).toBe(connections)
    }
    expect(renderShell({ guide: false })).not.toContain('href="/ledger-guide"')
  })

  it('keeps the active conversation and inspector controls scoped to chat', () => {
    const props = {
      conversationTitle: 'Long running conversation',
      conversationTag: '#trip',
      showContextInspector: true,
      infoPanePinned: true,
      onInfoPanePinnedChange: vi.fn(),
    }
    const html = renderShell({ ...props, page: 'playground' })
    expect(html).toContain('Long running conversation')
    expect(html).toContain('#trip')
    expect(html).toContain('aria-label="Unpin context panel"')
    expect(html).toMatch(/href="\/conversations\/trip"[^>]*aria-current="page"/)
    expect(html.match(/aria-current="page"/g)).toHaveLength(1)

    const mcp = renderShell({ ...props, page: 'mcp' })
    expect(mcp).toMatch(/href="\/mcp"[^>]*aria-current="page"/)
    expect(mcp.match(/aria-current="page"/g)).toHaveLength(1)
    expect(mcp).not.toMatch(/Long running conversation|#trip|Unpin context panel/)
  })

  it('keeps authorized MCP navigation without chat, model settings, billing or invitation labels', () => {
    const html = renderShell({ canCreate: false, canReadHistory: false })
    expect(html).toContain('href="/mcp"')
    expect(html).not.toMatch(/Private beta|conversation|Trip|GitHub|API key|Billing/i)
  })

  it('preserves the demo prefix on links, and hides empty management groups', () => {
    vi.stubGlobal('document', { documentElement: { dataset: { mode: 'guest' } } })
    const html = renderShell({ connections: false })
    expect(html).toContain('href="/demo/"')
    expect(html).toContain('href="/demo/conversations/trip"')
    expect(html).not.toMatch(/Manage|\/mcp/)
  })

  it('keeps distinct new and recent actions when the desktop rail is folded', () => {
    const html = renderShell({ sidebarPinned: false })
    expect(html).toContain('aria-label="Expand navigation"')
    expect(html).toContain('aria-label="New conversation"')
    expect(html).toContain('aria-label="Recent conversations"')
    expect(html).not.toContain('href="/conversations/trip"')
  })

  it('starts with one compact rail on tablet and only a drawer trigger on mobile', () => {
    vi.stubGlobal('window', { matchMedia: (query: string) => ({ matches: query.includes('1050px') }) })
    const tablet = renderShell()
    expect(tablet.match(/<nav\b/g)).toHaveLength(1)
    expect(tablet).toContain('aria-label="Expand navigation"')
    expect(tablet).not.toContain('aria-label="Menu"')

    vi.stubGlobal('window', { matchMedia: (query: string) => ({ matches: query.includes('840px') }) })
    const mobile = renderShell()
    expect(mobile).toMatch(/aria-label="Menu"[^>]+aria-expanded="false"/)
    expect(mobile).not.toMatch(/<nav\b|<dialog\b/)
    const chat = renderShell({
      page: 'playground', showContextInspector: true, conversationTitle: 'Trip',
      contextPanel: { open: false, setOpen: vi.fn(), trigger: { current: null } },
      infoPanePinned: true, onInfoPanePinnedChange: vi.fn(),
    })
    expect(chat).toMatch(/aria-label="Open Context Inspector"[^>]+aria-expanded="false"/)
    expect(chat).not.toMatch(/Unpin context panel|New conversation/)
  })
})
