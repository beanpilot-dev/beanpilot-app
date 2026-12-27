import { afterEach, describe, expect, it, vi } from 'vitest'
import { approveMcpProposal } from '../src/api/mcp'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('MCP proposal browser approval', () => {
  it('uses secure random bytes when randomUUID is unavailable', async () => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => {
      for (let index = 0; index < bytes.length; index += 1) bytes[index] = index
      return bytes
    })
    vi.stubGlobal('crypto', { getRandomValues })
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await approveMcpProposal('proposal-123', 'csrf-token')

    const request = fetchMock.mock.calls[0]?.[1] as RequestInit
    const body = JSON.parse(String(request.body)) as { idempotency_key: string }
    expect(getRandomValues).toHaveBeenCalledOnce()
    expect(body.idempotency_key).toMatch(/^browser_[0-9a-f-]{36}$/)
    expect(request.headers).toMatchObject({ 'X-CSRF-Token': 'csrf-token' })
  })
})
