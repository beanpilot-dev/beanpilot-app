import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyEndpointToClipboard } from '../src/components/McpConnectionsPanel'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('MCP endpoint clipboard fallback', () => {
  it('signals manual copy when the Clipboard API is missing', async () => {
    vi.stubGlobal('navigator', {})
    await expect(copyEndpointToClipboard('https://example.test/mcp')).resolves.toBe(false)
  })

  it('copies the exact endpoint when the Clipboard API is available', async () => {
    const endpoint = 'https://example.test/mcp/c/connection-123'
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })

    await expect(copyEndpointToClipboard(endpoint)).resolves.toBe(true)
    expect(writeText).toHaveBeenCalledWith(endpoint)
  })

  it('lets the caller show manual copy when clipboard permission is denied', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } })
    await expect(copyEndpointToClipboard('https://example.test/mcp')).rejects.toThrow('denied')
  })
})
