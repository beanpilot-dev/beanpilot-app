import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { WorkspaceHeader } from '../src/components/WorkspaceHeader'

describe('workspace header', () => {
  it('shows the shared brand and identifies the active workspace page', () => {
    const output = renderToStaticMarkup(
      <WorkspaceHeader page="overview" onNavigate={vi.fn()} onSignOut={vi.fn()} />,
    )

    expect(output).toContain('/beanpilot.svg')
    expect(output).toContain('alt="BeanPilot"')
    expect(output).not.toContain('/icon.svg')
    expect(output).toContain('aria-current="page"')
    expect(output).toContain('Repository and client connections')
    expect(output).toContain('Conversations and ledger work')
  })

  it('keeps the current conversation title and tag in the Playground header', () => {
    const output = renderToStaticMarkup(
      <WorkspaceHeader
        page="playground"
        onNavigate={vi.fn()}
        onSignOut={vi.fn()}
        conversationTitle="Long running conversation"
        conversationTag="#trip"
        sidebarPinned
        onSidebarPinnedChange={vi.fn()}
        showContextInspector
        infoPanePinned
        onInfoPanePinnedChange={vi.fn()}
      />,
    )

    expect(output).toContain('Long running conversation')
    expect(output).toContain('#trip')
    expect(output).toContain('aria-label="Unpin conversation sidebar"')
    expect(output).toContain('aria-label="Unpin context panel"')
    expect(output).toContain('aria-current="page"')
  })
})
