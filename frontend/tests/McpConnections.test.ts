import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMcpConnection, revokeMcpConnection } from '../src/api/mcp'
import { getConnectionRepositoryName, isMcpManagementReady } from '../src/components/McpConnectionsPanel'
import type { McpConnectionSummary } from '../src/api/contracts/mcp'
import type { WorkspaceGitHubStatus } from '../src/api/contracts/workspace'

const readyStatus: WorkspaceGitHubStatus = {
  workspace: { id: 'workspace-1', name: 'Workspace', integration_status: 'ready', integration_status_reason: null },
  repository: { id: 'repository-1', full_name: 'owner/ledger', default_branch: 'main' },
  ledger_snapshot: { setup_status: 'completed', entry_path: 'main.bean', sidecar_main_path: 'agent_inc/main.bean', sidecar_write_dir: 'agent_inc', validation_status: 'valid', validated_revision: 'abc123', validated_at: null },
  github_check: { status: 'healthy', checked_at: new Date().toISOString(), reason_code: null },
}

const connection: McpConnectionSummary = {
  id: 'connection-1', label: null, status: 'revoked', branch: 'main', repository_id: 'repository-old',
  resource: 'resource', endpoint: 'https://example.test/c/connection-1', created_at: '2026-01-01T00:00:00Z', revoked_at: null,
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('MCP connection management', () => {
  it('uses saved health and completed valid setup while the server checks action authorization', () => {
    expect(isMcpManagementReady(readyStatus)).toBe(true)
    expect(isMcpManagementReady({ ...readyStatus, ledger_snapshot: {
      ...readyStatus.ledger_snapshot!, validation_status: 'balance_errors',
    } })).toBe(true)
    expect(isMcpManagementReady({ ...readyStatus, github_check: { ...readyStatus.github_check!, status: 'unavailable' } })).toBe(false)
    expect(isMcpManagementReady({ ...readyStatus, github_check: { ...readyStatus.github_check!, checked_at: '2020-01-01T00:00:00Z' } })).toBe(true)
    for (const checkStatus of ['unchecked', 'app_removed', 'suspended', 'repository_access_removed'] as const) {
      expect(isMcpManagementReady({ ...readyStatus, github_check: { ...readyStatus.github_check!, status: checkStatus } })).toBe(false)
    }
    expect(isMcpManagementReady({ ...readyStatus, workspace: { ...readyStatus.workspace, integration_status: 'revoked' } })).toBe(false)
    expect(isMcpManagementReady({ ...readyStatus, ledger_snapshot: { ...readyStatus.ledger_snapshot!, setup_status: 'pending' } })).toBe(false)
    expect(isMcpManagementReady({ ...readyStatus, ledger_snapshot: { ...readyStatus.ledger_snapshot!, validation_status: 'failed' } })).toBe(false)
    expect(isMcpManagementReady(null)).toBe(false)
  })

  it('does not label a historical connection with the current repository name', () => {
    expect(getConnectionRepositoryName(connection, readyStatus)).toBeNull()
    expect(getConnectionRepositoryName({ ...connection, repository_id: 'repository-1' }, readyStatus)).toBe('owner/ledger')
  })

  it('creates with the reviewed binding and CSRF contract', async () => {
    vi.stubGlobal('window', { location: { origin: 'https://beanpilot.test' } })
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ connection: {} }), { status: 201 }))
    vi.stubGlobal('fetch', fetchMock)

    const binding = { source_id: 'repository-1', branch: 'main', config_version: 'version' }
    await createMcpConnection('csrf-secret', 'Finance client', binding)

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/mcp/connections')
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('include')
    expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf-secret')
    expect(new Headers(init.headers).get('Origin')).toBe('https://beanpilot.test')
    expect(JSON.parse(String(init.body))).toEqual({ label: 'Finance client', expected_binding: binding })
  })

  it('revokes through the owner-scoped route and encodes the connection id', async () => {
    vi.stubGlobal('window', { location: { origin: 'https://beanpilot.test' } })
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ revoked: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await revokeMcpConnection('connection/1', 'csrf-secret')

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/mcp/connections/connection%2F1/revoke')
    expect(init.method).toBe('POST')
    expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf-secret')
  })
})
