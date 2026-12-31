import { afterEach, describe, expect, it, vi } from 'vitest'
import { conversationPath, parseAppRoute, workspaceRouteRedirect } from '../src/app-navigation'
import { currentAppLocation, currentAppPath } from '../src/runtime'

describe('application navigation', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('distinguishes ledger guide and review links from their parent screens', () => {
    vi.stubGlobal('location', new URL('https://app.example.org/mcp#ledger-guide'))
    expect(currentAppPath()).toBe('/mcp')
    expect(currentAppLocation()).toBe('/mcp#ledger-guide')
    expect(parseAppRoute(currentAppPath(), location.hash)).toEqual({ kind: 'guide' })
    expect(parseAppRoute('/ledger-guide')).toEqual({ kind: 'guide' })
    expect(parseAppRoute('/mcp', '#mcp-connections')).toEqual({ kind: 'mcp' })
    expect(parseAppRoute('/mcp', '#ledger-guide-extra')).toEqual({ kind: 'mcp' })
    expect(parseAppRoute('/conversations/abc', '#ledger-guide')).toEqual({ kind: 'conversation', conversationId: 'abc' })
    vi.stubGlobal('document', { documentElement: { dataset: { mode: 'guest' } } })
    vi.stubGlobal('location', new URL('https://app.example.org/demo/conversations/abc?tab=1#review-item'))
    expect(currentAppPath()).toBe('/conversations/abc')
    expect(currentAppLocation()).toBe('/conversations/abc?tab=1#review-item')
  })

  it('preserves a conversation route while workspace readiness is unknown', () => {
    const route = parseAppRoute('/conversations/conversation-123')

    expect(route).toEqual({ kind: 'conversation', conversationId: 'conversation-123' })
    expect(workspaceRouteRedirect(route, null)).toBeNull()
    expect(workspaceRouteRedirect(route, 'ready')).toBeNull()
  })

  it('opens the overview at the workspace home and keeps new chat on Playground', () => {
    expect(parseAppRoute('/')).toEqual({ kind: 'overview' })
    expect(parseAppRoute('/playground')).toEqual({ kind: 'playground' })
  })

  it('routes first-run workspaces to onboarding and retains completed setup for recovery', () => {
    const route = parseAppRoute('/conversations/conversation-123')

    expect(workspaceRouteRedirect(route, 'not_connected')).toBe('/onboarding')
    expect(workspaceRouteRedirect(route, 'setting_up', 'completed')).toBe('/onboarding')
    expect(workspaceRouteRedirect({ kind: 'onboarding' }, 'setting_up', 'completed')).toBeNull()
    expect(workspaceRouteRedirect(route, 'revoked', 'completed')).toBeNull()
    expect(workspaceRouteRedirect({ kind: 'overview' }, 'suspended', 'completed')).toBeNull()
    expect(workspaceRouteRedirect({ kind: 'onboarding' }, 'ready')).toBe('/')
    expect(workspaceRouteRedirect({ kind: 'onboarding' }, 'revoked', 'completed')).toBe('/')
  })

  it('keeps the connections route accessible during setup and ledger repair', () => {
    const route = parseAppRoute('/mcp')
    expect(route).toEqual({ kind: 'mcp' })
    for (const status of ['ready', 'not_connected', 'revoked', null]) {
      expect(workspaceRouteRedirect(route, status)).toBeNull()
    }
  })

  it('requires a configured workspace to follow either guide route', () => {
    for (const route of [parseAppRoute('/ledger-guide'), parseAppRoute('/mcp', '#ledger-guide')]) {
      expect(workspaceRouteRedirect(route, 'not_connected')).toBe('/onboarding')
      expect(workspaceRouteRedirect(route, 'ready')).toBeNull()
    }
  })

  it('round-trips encoded conversation ids', () => {
    const path = conversationPath('conversation/with spaces')

    expect(path).toBe('/conversations/conversation%2Fwith%20spaces')
    expect(parseAppRoute(path)).toEqual({
      kind: 'conversation',
      conversationId: 'conversation/with spaces',
    })
  })
})
