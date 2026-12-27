import { afterEach, describe, expect, it, vi } from 'vitest'
import { deleteMcpConnection, renameMcpConnection } from '../src/api/mcp'
afterEach(() => { vi.unstubAllGlobals() })
describe('connection mutations', () => {
  it('sends a bounded route identifier, trimmed name, cookie credentials and CSRF for rename', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ connection: { id: 'one' } })))
    vi.stubGlobal('fetch', fetch)
    await renameMcpConnection('one/two', 'csrf-value', ' New name ')
    expect(fetch).toHaveBeenCalledWith('/api/mcp/connections/one%2Ftwo', expect.objectContaining({ method: 'PATCH', credentials: 'include', headers: expect.objectContaining({ 'X-CSRF-Token': 'csrf-value' }), body: '{"label":"New name"}' }))
  })
  it('deletes through the session-only mutation endpoint and propagates failure', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('{"deleted":true}'))
    vi.stubGlobal('fetch', fetch)
    expect(await deleteMcpConnection('one', 'csrf-value')).toEqual({ deleted: true })
    expect(fetch).toHaveBeenCalledWith('/api/mcp/connections/one', expect.objectContaining({ method: 'DELETE', credentials: 'include', headers: { 'X-CSRF-Token': 'csrf-value' } }))
    fetch.mockResolvedValue(new Response('{"detail":"Connection not found"}', { status: 404 }))
    await expect(deleteMcpConnection('missing', 'csrf-value')).rejects.toThrow()
  })
})
