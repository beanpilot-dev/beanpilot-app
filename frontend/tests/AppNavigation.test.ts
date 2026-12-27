import { describe, expect, it } from 'vitest'
import { conversationPath, parseAppRoute, workspaceRouteRedirect } from '../src/app-navigation'

describe('application navigation', () => {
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

  it('round-trips encoded conversation ids', () => {
    const path = conversationPath('conversation/with spaces')

    expect(path).toBe('/conversations/conversation%2Fwith%20spaces')
    expect(parseAppRoute(path)).toEqual({
      kind: 'conversation',
      conversationId: 'conversation/with spaces',
    })
  })
})
