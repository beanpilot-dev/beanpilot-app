import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getAppMode, getStandaloneWorkspace } from '../src/api/app'
import { ledgerStatuses } from '../src/api/contracts/app'

vi.mock('../src/hooks/useWorkspaceCapabilities', () => ({
  useWorkspaceCapabilities: () => ({
    capabilities: {
      canManageConnections: true, canCreateConversation: false, canReadConversations: false,
      showContextInspector: false, enableChatAttachments: false,
    },
  }),
}))

const session = vi.hoisted(() => vi.fn())
vi.mock('../src/lib/auth-client', () => ({ useSession: session, signIn: {}, signUp: {}, signOut: vi.fn() }))
afterEach(() => {
  vi.unstubAllGlobals()
  session.mockReset()
})

it('requires an explicit deployment mode before entering either account flow', async () => {
  const request = vi.fn()
  vi.stubGlobal('fetch', request)
  for (const value of [{ mode: 'hosted' }, { mode: 'standalone', initialized: false }]) {
    request.mockResolvedValueOnce(Response.json(value))
    await expect(getAppMode()).resolves.toEqual(value)
  }
  expect(request).toHaveBeenCalledWith('/api/app/mode', expect.objectContaining({
    credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
  }))
  for (const value of [{ mode: 'standalone' }, { mode: 'demo' }, {}, { mode: 'standalone', initialized: 1 }]) {
    request.mockResolvedValueOnce(Response.json(value))
    await expect(getAppMode()).rejects.toThrow()
  }
})

it('only accepts known owner status responses from the authenticated endpoint', async () => {
  const signal = new AbortController().signal
  const request = vi.fn()
  vi.stubGlobal('fetch', request)
  for (const status of ledgerStatuses) {
    const value = { status, branch: 'books/live', request_id: 'fixture' }
    request.mockResolvedValueOnce(Response.json(value))
    await expect(getStandaloneWorkspace(signal)).resolves.toEqual(value)
  }
  expect(request).toHaveBeenCalledWith('/api/app/standalone-workspace', expect.objectContaining({
    credentials: 'include', redirect: 'error', cache: 'no-store', signal,
  }))
  for (const status of ['unexpected', '__proto__']) {
    request.mockResolvedValueOnce(Response.json({ status, branch: 'main', request_id: 'fixture' }))
    await expect(getStandaloneWorkspace(signal)).rejects.toThrow()
  }
})

describe.each(['en', 'zh-CN'])('owner workspace in %s', language => {
  it('separates local setup, owner sign-in and ledger diagnostics', async () => {
    vi.resetModules()
    vi.stubGlobal('navigator', { language })
    const location = new URL('https://example.test/')
    vi.stubGlobal('window', { location })
    vi.stubGlobal('location', location)
    const { LedgerStatus } = await import('../src/components/OwnerSetup')
    const { default: App } = await import('../src/App')
    const initial = renderToStaticMarkup(<App mode={{ mode: 'standalone', initialized: false }} />)
    expect(initial).toContain('npm run owner:init')
    expect(initial).not.toContain('<form')
    expect(session).not.toHaveBeenCalled()
    session.mockReturnValue({ data: null, isPending: false })
    const login = renderToStaticMarkup(<App mode={{ mode: 'standalone', initialized: true }} />)
    expect(login).toContain('login-password')
    expect(login).not.toMatch(/forgot-password|request-invite|GitHub|landing\/|<a\b/)
    session.mockReturnValue({ data: { user: { id: 'owner' } }, isPending: false })
    const workspace = renderToStaticMarkup(<App mode={{ mode: 'standalone', initialized: true }} />)
    expect(workspace).toContain('workspace-overview__heading')
    expect(workspace).toContain('href="/mcp"')
    expect(workspace).not.toContain('id="mcp-connections"')
    expect(workspace).toContain('workspace-activity')
    expect(workspace).not.toMatch(/GitHub|OAuth|playground|app.betaBadge|邀请内测/)
    for (const pathname of ['/approve/mcpp_123', '/mcp']) {
      location.pathname = pathname
      session.mockReturnValue({ data: null, isPending: false })
      const signin = renderToStaticMarkup(<App mode={{ mode: 'standalone', initialized: true }} />)
      expect(signin).toContain('login-password')
      expect(signin).not.toMatch(/forgot-password|request-invite|GitHub|landing\//)
      session.mockReturnValue({ data: { user: { id: 'owner' } }, isPending: false })
      const page = renderToStaticMarkup(<App mode={{ mode: 'standalone', initialized: true }} />)
      expect(page).toContain(pathname === '/mcp' ? 'id="mcp-connections"' : 'mcp-review__content')
      expect(page).not.toMatch(/GitHub|OAuth|playground|workspace-activity/)
      if (pathname.startsWith('/approve/')) {
        expect(page).toEqual(renderToStaticMarkup(<App mode={{ mode: 'hosted' }} />))
      }
    }
    for (const status of ledgerStatuses) {
      const markup = renderToStaticMarkup(
        <LedgerStatus check={{ status, branch: 'books/live', request_id: 'request-test' }} />,
      )
      expect(markup).toContain('books/live')
      expect(markup).not.toMatch(/owner\.|<a\b|<form|<button/)
      expect(markup.includes('request-test')).toBe(status !== 'ready')
      expect(markup.includes('npm run owner:rebind')).toBe(status === 'binding_changed')
      if (status === 'sidecar_missing') expect(markup).toContain('include')
      expect(markup).not.toMatch(/侧车|sidecar|裸仓库|bare repository|挂载的仓库|mounted repository/i)
      if (language === 'zh-CN' && ['ready', 'sidecar_missing'].includes(status)) {
        expect(markup).toContain('BeanPilot 的记账文件')
      }
      if (status === 'ready') expect(markup).toContain(language === 'en' ? 'Ledger ready' : '账本已就绪')
    }
  })
})
