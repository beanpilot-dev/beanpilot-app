import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { McpConnectionSummary, McpLedger } from '../src/api/contracts/mcp'
import { getMcpLedger } from '../src/api/mcp'
import { canPropose, connectionCapabilities, connectionMatches, loadMcpLedger } from '../src/hooks/useMcpLedger'
import { tokenScopes } from '../src/components/McpAccessContent'
import { McpConnectionsPanel } from '../src/components/McpConnectionsPanel'
import { McpConnectionDialog } from '../src/components/McpConnectionDialog'

const binding = { source_id: 'pinned-source', config_version: 'layout', branch: 'books/live' }
const read = { developer_token: true, oauth: false, scopes: ['ledger:read'], tools: ['ledger_status'] }
const write = { ...read, scopes: ['ledger:read', 'ledger:propose'], tools: ['ledger_status', 'prepare_change_set'] }
const ledger: McpLedger = { status: 'ready', request_id: 'fixture', binding, capabilities: read }
const row: McpConnectionSummary = {
  status: 'active', binding, repository_id: null, id: 'connection', label: 'Client',
  branch: binding.branch, resource: '/api/mcp/c/id', endpoint: '/api/mcp/c/id',
  created_at: '2026-01-01', revoked_at: null,
}
afterEach(() => vi.unstubAllGlobals())

describe('one MCP workspace across deployment modes', () => {
  it('uses the owner session and resolves readiness and capabilities with one request', async () => {
    const signal = new AbortController().signal
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(ledger))
    vi.stubGlobal('fetch', fetch)
    await expect(loadMcpLedger(true, signal)).resolves.toEqual({
      ledger, check: { branch: binding.branch, request_id: 'fixture', status: 'ready' },
    })
    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch).toHaveBeenCalledWith('/api/mcp/ledger', expect.objectContaining({
      credentials: 'include', cache: 'no-store', signal, redirect: 'error',
    }))
  })

  it('keeps owner diagnostics available when MCP is disabled and never falls back on a denied request', async () => {
    const signal = new AbortController().signal
    const check = { branch: binding.branch, status: 'sidecar_missing', request_id: 'fixture' }
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({}, { status: 404 }))
      .mockResolvedValueOnce(Response.json(check))
      .mockResolvedValueOnce(Response.json({}, { status: 403 }))
    vi.stubGlobal('fetch', fetch)
    await expect(loadMcpLedger(true, signal)).resolves.toEqual({ disabled: true, check })
    await expect(loadMcpLedger(true, signal)).rejects.toMatchObject({ status: 403 })
    expect(fetch.mock.calls.map(call => call[0])).toEqual(['/api/mcp/ledger', '/api/app/standalone-workspace', '/api/mcp/ledger'])
  })

  it('rejects unknown status, missing binding and malformed capabilities', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    for (const patch of [{ status: 'unrecognized' }, { binding: null }, { capabilities: { ...read, scopes: 'ledger:read' } }]) {
      fetch.mockResolvedValueOnce(Response.json({ ...ledger, ...patch }))
      await expect(getMcpLedger(new AbortController().signal)).rejects.toThrow()
    }
  })

  it('requires the full standalone binding and active status for credential issuance', () => {
    expect(connectionMatches(ledger, row)).toBe(true)
    for (const patch of [{ source_id: 'other' }, { config_version: 'older' }, { branch: 'other' }]) {
      expect(connectionMatches(ledger, { ...row, binding: { ...binding, ...patch } })).toBe(false)
    }
    expect(connectionMatches(ledger, { ...row, branch: 'other' })).toBe(false)
    expect(connectionMatches(ledger, { ...row, status: 'revoked' })).toBe(false)
  })

  it('keeps hosted credentials available on a verified non-default branch of the same repository', () => {
    const hosted = { ...row, repository_id: binding.source_id, binding: { ...binding, branch: 'other' }, branch: 'other' }
    expect(connectionMatches(ledger, hosted)).toBe(true)
    expect(connectionMatches(ledger, { ...hosted, binding: { ...hosted.binding, config_version: 'stale' } })).toBe(false)
    expect(connectionMatches(ledger, { ...hosted, binding: undefined })).toBe(false)
    expect(connectionMatches(ledger, { ...hosted, repository_id: 'another' })).toBe(false)
    expect(connectionMatches(ledger, { ...hosted, status: 'revoked' })).toBe(false)
  })

  it('only requests supported, explicitly selected scopes', () => {
    expect(tokenScopes(read, 'reviewed_write')).toEqual(['ledger:read'])
    expect(canPropose({ ...write, tools: read.tools })).toBe(false)
    expect(tokenScopes(write, 'read')).toEqual(['ledger:read'])
    expect(tokenScopes(write, 'reviewed_write')).toEqual(['ledger:read', 'ledger:propose'])
    const hosted = { ...write, oauth: true }
    expect(tokenScopes(hosted, 'reviewed_write')).toEqual(hosted.scopes)
  })

  it('keeps the client list below Add for both access modes and still shows binding failures', () => {
    function render(bindingStatus: McpLedger) {
      return renderToStaticMarkup(<McpConnectionsPanel standalone status={null} access={{
        ledger: bindingStatus, checking: false, disabled: false, refresh: vi.fn(),
      }} />)
    }
    for (const html of [render(ledger), render({ ...ledger, capabilities: write })]) {
      expect(html).toContain('<h1 id="mcp-management-title">MCP connections</h1>')
      expect(html).toContain('</header><div class="mcp-management__list-heading">')
      expect(html).not.toContain(binding.branch)
      expect(html).not.toMatch(/GitHub|OAuth|pinned-source|mcp-management__ledger/)
    }
    const invalid = render({ ...ledger, status: 'binding_changed' })
    expect(invalid).toContain('mcp-management__dependency')
    expect(invalid).not.toMatch(/GitHub|OAuth|pinned-source/)
  })

  it('leaves the ledger guide out of the MCP client list in both management modes', () => {
    const render = (enabled: boolean) => renderToStaticMarkup(<McpConnectionsPanel standalone status={null}
      access={{ ledger: { ...ledger, management_enabled: enabled }, checking: false, disabled: false, refresh: vi.fn() }} />)
    for (const output of [render(true), render(false)]) {
      expect(output).not.toMatch(/guide-title|guide-help|ledger-memory|ledger-guide/)
    }
  })

  it('only offers read grants on an alternate hosted branch', () => {
    const hosted = { ...row, repository_id: binding.source_id }
    expect(connectionCapabilities({ ...ledger, capabilities: write }, hosted)).toEqual(write)
    expect(connectionCapabilities({ ...ledger, capabilities: write }, { ...hosted, branch: 'audit', binding: { ...binding, branch: 'audit' } })).toEqual(read)
  })

  it('requires explicit confirmation to revoke a named connection', () => {
    const dialog = renderToStaticMarkup(<McpConnectionDialog mode="revoke" label="Mobile" repository="sample/books" branch="audit"
      busy={false} error={null} onLabel={vi.fn()} onClose={vi.fn()} restoreFocus={vi.fn()} onSubmit={vi.fn()} />)
    expect(dialog).toContain('Mobile')
    expect(dialog).toContain('sample/books')
    expect(dialog).toContain('audit')
    expect(dialog).toContain('workspace-button--danger')
    expect(dialog).not.toContain('<input')
  })
})
