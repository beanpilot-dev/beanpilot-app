import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getWorkspaceCapabilities } from '../src/api/app'
import { loadMcpLedger } from '../src/hooks/useMcpLedger'
import { useWorkspaceCapabilities } from '../src/hooks/useWorkspaceCapabilities'

const flags = { showContextInspector: true, enableChatAttachments: false }
const hosted = { ...flags, canCreateConversation: true, canReadConversations: true, canManageConnections: true }
const owner = { ...hosted, canCreateConversation: false, canReadConversations: false, showContextInspector: false }
afterEach(() => vi.unstubAllGlobals())

describe('authenticated workspace capabilities', () => {
  it('uses the owner session and keeps history independent of creating conversations', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const signal = new AbortController().signal
    for (const value of [hosted, owner, { ...hosted, canCreateConversation: false, canManageConnections: false }]) {
      fetch.mockResolvedValueOnce(Response.json(value))
      await expect(getWorkspaceCapabilities(value === owner, signal)).resolves.toEqual(value)
    }
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(fetch).toHaveBeenCalledWith('/api/app/capabilities', expect.objectContaining({
      credentials: 'include', signal, cache: 'no-store', redirect: 'error',
    }))
  })

  it('skips disabled MCP endpoints and preserves standalone repair checks', async () => {
    const check = { branch: 'main', status: 'sidecar_missing', request_id: 'check' }
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(check))
    vi.stubGlobal('fetch', fetch)
    const signal = new AbortController().signal
    await expect(loadMcpLedger(false, signal, false)).resolves.toMatchObject({ disabled: true })
    expect(fetch).not.toHaveBeenCalled()
    await expect(loadMcpLedger(true, signal, false)).resolves.toEqual({ disabled: true, check })
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/app/standalone-workspace'])
  })

  it('cannot enable unregistered hosted routes from unexpected standalone flags', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ ...hosted, enableChatAttachments: true })))
    await expect(getWorkspaceCapabilities(true, new AbortController().signal)).resolves.toEqual(owner)
  })

  it('uses legacy flags and ledger detection only when the endpoint does not exist', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({}, { status: 404 }))
      .mockResolvedValueOnce(Response.json(flags))
      .mockResolvedValueOnce(Response.json({}, { status: 404 }))
    vi.stubGlobal('fetch', fetch)
    const signal = new AbortController().signal
    await expect(getWorkspaceCapabilities(false, signal)).resolves.toEqual({ ...hosted, legacyMcpDetection: true })
    await expect(getWorkspaceCapabilities(true, signal)).resolves.toEqual({ ...owner, legacyMcpDetection: true })
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/app/capabilities', '/api/app/feature-flags', '/api/app/capabilities',
    ])
  })

  it('keeps guest requests on the existing guest flags path', async () => {
    vi.stubGlobal('document', { documentElement: { dataset: { mode: 'guest' } } })
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ ...flags, enableChatAttachments: true }))
    vi.stubGlobal('fetch', fetch)
    await expect(getWorkspaceCapabilities(false, new AbortController().signal)).resolves.toEqual({
      ...hosted, canManageConnections: false,
    })
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/app/feature-flags'])
  })

  it('preserves guest replay without optional flags, but respects an expired guest session', async () => {
    vi.stubGlobal('document', { documentElement: { dataset: { mode: 'guest' } } })
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({}, { status: 404 }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json({}, { status: 401 }))
    vi.stubGlobal('fetch', fetch)
    const signal = new AbortController().signal
    for (let i = 0; i < 2; i++) {
      await expect(getWorkspaceCapabilities(false, signal)).resolves.toEqual({
        ...hosted, canManageConnections: false, showContextInspector: false,
      })
    }
    await expect(getWorkspaceCapabilities(false, signal)).rejects.toMatchObject({ status: 401 })
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(Array(3).fill('/api/app/feature-flags'))
  })

  it('does not downgrade invalid, expired or failed responses to a legacy request', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    for (const result of [Response.json({ ...hosted, canManageConnections: 'false' }), Response.json(flags),
      ...[401, 403, 503].map(status => Response.json({}, { status }))]) {
      fetch.mockResolvedValueOnce(result)
      await expect(getWorkspaceCapabilities(false, new AbortController().signal)).rejects.toThrow()
    }
    expect(fetch).toHaveBeenCalledTimes(5)
  })

  it('discards late results after a user switch and retries without showing stale permissions', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('document', new EventTarget())
    vi.stubGlobal('window', Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {} }))
    const container = Object.assign(new EventTarget(), { nodeType: 1, tagName: 'DIV', ownerDocument: document })
    const root = createRoot(container as unknown as Element)
    let finish!: (value: Response) => void
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(hosted))
      .mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
      .mockResolvedValueOnce(Response.json({}, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ ...hosted, canManageConnections: false }))
    vi.stubGlobal('fetch', fetch)
    let state!: ReturnType<typeof useWorkspaceCapabilities>
    function Probe({ id }: { id: string }) {
      state = useWorkspaceCapabilities(id, false)
      return null
    }
    try {
      await act(async () => root.render(<Probe id="a" />))
      expect(state.capabilities).toEqual(hosted)
      await act(async () => root.render(<Probe id="b" />))
      expect(state.capabilities).toBeNull()
      await act(async () => root.render(<Probe id="c" />))
      expect(fetch.mock.calls[1][1].signal.aborted).toBe(true)
      await act(async () => finish(Response.json(hosted)))
      expect(state.error).toBe(true)
      expect(state.capabilities).toBeNull()
      await act(async () => state.retry())
      expect(state.error).toBe(false)
      expect(state.capabilities?.canManageConnections).toBe(false)
    } finally {
      act(() => root.unmount())
    }
  })
})
