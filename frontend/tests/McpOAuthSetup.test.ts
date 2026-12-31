import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { oauthRedirectTarget } from '../src/lib/oauth-redirect'
import { createMcpOAuthClient, getMcpSetup, changeMcpOAuthClient, issueMcpDeveloperToken } from '../src/api/mcp'
import { createInformationDisplay, isInformationDisplayActive, resolveMcpDocumentationUrl } from '../src/components/McpAccessContent'
import { McpInformationPanel, openMcpInformationWindow } from '../src/components/McpInformationWindow'
import { ConsentDetails } from '../src/components/McpConsentPage'
import type { McpInformationTarget } from '../src/components/McpInformationWindow'
afterEach(() => vi.unstubAllGlobals())
describe('OAuth setup and continuation', () => {
  it('only shows the verified callback host and permissions in the consent context', () => {
    const context = {
      client_name: 'Sample client', connection_name: 'Sample connection',
      repository_name: 'example/book', branch: 'main', scopes: ['ledger:read'],
    }
    const query = new URLSearchParams({ redirect_uri: 'https://app.example.test:8443/return?private=value', state: 'synthetic-state' }).toString()
    const render = (scopes: string[], search = query) => renderToStaticMarkup(createElement(ConsentDetails, {
      context: { ...context, scopes }, query: search,
    }))
    const readOnly = render(context.scopes)
    expect(readOnly).toContain('app.example.test:8443')
    expect(readOnly).toContain('Read ledger')
    expect(readOnly).not.toMatch(/synthetic-state|return\?|private=value|Propose changes|Every publication/)
    expect(render(['ledger:read', 'ledger:propose', 'offline_access'])).toContain('Every publication requires your separate approval.')
    expect(render([], query + '&' + query)).not.toContain('app.example.test')
    expect(render([], 'redirect_uri=https://user:pass@app.example.test')).not.toContain('app.example.test')
  })

  it('falls back to inline one-time display when window.open is blocked and guards staleness on dismiss/close', () => {
    vi.stubGlobal('window', { open: vi.fn(() => null), location: { origin: 'https://books.example.test:8443' } })
    const blockedTarget = openMcpInformationWindow()
    expect(blockedTarget).toBeNull()

    const inlineDisplay = createInformationDisplay(blockedTarget, 1)
    expect(inlineDisplay).toEqual({ mode: 'inline', target: null, requestId: 1 })
    expect(isInformationDisplayActive(inlineDisplay, 1, null)).toBe(true)
    // Dismissing (or pagehide/unmount) increments the token and invalidates in-flight responses.
    expect(isInformationDisplayActive(inlineDisplay, 2, null)).toBe(false)

    const fakeWindow = { closed: false } as unknown as Window
    const fakeTarget = { window: fakeWindow, root: {} as HTMLElement } as McpInformationTarget
    const windowDisplay = createInformationDisplay(fakeTarget, 3)
    expect(windowDisplay.mode).toBe('window')
    expect(isInformationDisplayActive(windowDisplay, 3, fakeTarget)).toBe(true)
    ;(fakeWindow as { closed: boolean }).closed = true
    expect(isInformationDisplayActive(windowDisplay, 3, fakeTarget)).toBe(false)
  })

  it('uses the dedicated guide first and only falls back to an explicitly configured site', () => {
    const config = { appOrigin: 'https://app.example.test', siteOrigin: 'https://site.example.test' }
    expect(resolveMcpDocumentationUrl(null, config.appOrigin, config)).toBe('https://site.example.test/guide#mcp')
    expect(resolveMcpDocumentationUrl('', 'http://localhost:3000')).toBeUndefined()
    const docs = 'https://docs.example.test:8443/mcp?lang=zh#setup'
    expect(resolveMcpDocumentationUrl(docs, config.appOrigin, config)).toBe(docs)
    expect(resolveMcpDocumentationUrl(docs, config.appOrigin, { ...config, siteOrigin: null })).toBe(docs)
    expect(resolveMcpDocumentationUrl(docs, config.appOrigin, null)).toBe(docs)
    for (const invalid of ['javascript:alert(1)', '/landing/guide', '//other.test', 'http://other.test',
      'https://user@other.test', 'https://@other.test', 'https://docs.test:0', 'https://docs.test\\@other.test',
      'https://docs.test/\nhelp', 'https:docs.test', 'https://*.test', 'https://127.1', 'https://[bad]']) {
      expect(resolveMcpDocumentationUrl(invalid, config.appOrigin, config)).toBe('https://site.example.test/guide#mcp')
      expect(resolveMcpDocumentationUrl(invalid, config.appOrigin)).toBeUndefined()
    }
  })

  it('renders one-time secret warnings and acknowledgement labels in McpInformationPanel', () => {
    const tokenHtml = renderToStaticMarkup(createElement(McpInformationPanel, {
      values: { endpoint: 'https://books.example.test:8443/api/mcp/c/1', token: 'bp_synthetic_token' },
      pending: false,
      onDismiss: vi.fn(),
    }))
    expect(tokenHtml).toContain('This token is shown only once. Save it before closing.')
    expect(tokenHtml).toContain('I have saved these credentials')
    expect(tokenHtml).not.toContain('bp_synthetic_token')
    expect(tokenHtml).toContain('Show credential')
    expect(tokenHtml).toContain('Copy · Bearer token')

    const infoOnlyHtml = renderToStaticMarkup(createElement(McpInformationPanel, {
      values: { endpoint: 'https://books.example.test:8443/api/mcp/c/1', clientId: 'client-1', publicClient: true },
      pending: false,
      onDismiss: vi.fn(),
    }))
    expect(infoOnlyHtml).toContain('Close')
    expect(infoOnlyHtml).toContain('PKCE')
  })

  it('accepts server-returned cloud and public loopback callbacks and rejects unsafe schemes', () => {
    expect(oauthRedirectTarget('https://client.example.test/callback?code=fixture', 'https://beanpilot.test')).toContain('https://client.example.test/')
    expect(oauthRedirectTarget('http://127.0.0.1:4321/callback?code=fixture', 'https://beanpilot.test')).toContain('127.0.0.1:4321')
    for (const url of ['javascript:alert(1)', 'http://attacker.test/callback', 'https://user:secret@client.test/callback']) expect(() => oauthRedirectTarget(url, 'https://beanpilot.test')).toThrow()
  })
  it('uses owner-session CSRF routes and never puts credentials in URLs', async () => {
    const mock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ client_id: 'fixture', client_secret: 'synthetic' }), { status: 201 }))
    vi.stubGlobal('fetch', mock)
    await createMcpOAuthClient('connection/1', 'csrf', { name: 'ChatGPT', redirect_uri: 'https://client.test/callback', client_type: 'cloud', access: 'read' })
    const [url, init] = mock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/mcp/connections/connection%2F1/oauth-clients')
    expect(init.credentials).toBe('include'); expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf')
    expect(JSON.parse(String(init.body))).toMatchObject({ client_type: 'cloud', access: 'read' })
    await changeMcpOAuthClient('connection/1', 'client/1', 'csrf', 'rotate')
    expect(mock.mock.calls[1][0]).toBe('/api/mcp/connections/connection%2F1/oauth-clients/client%2F1/rotate')
  })
  it('loads setup and sends selected token permission and lifetime explicitly', async () => {
    const mock = vi.fn().mockImplementation(async () => new Response('{}'))
    vi.stubGlobal('fetch', mock); vi.stubGlobal('window', { location: { origin: 'https://beanpilot.test' } })
    await getMcpSetup('fixture')
    expect(mock.mock.calls[0][0]).toBe('/api/mcp/connections/fixture/setup')
    await issueMcpDeveloperToken('fixture', 'csrf', { scopes: ['ledger:read'], expires_in_days: 7 })
    expect(JSON.parse(mock.mock.calls[1][1].body)).toEqual({ scopes: ['ledger:read'], expires_in_days: 7 })
  })
})
