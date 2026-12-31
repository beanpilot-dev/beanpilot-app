import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { WorkspaceGitHubStatus } from '../src/api/contracts/workspace'
import { canReviewWritePreview, LedgerAccessCard } from '../src/components/LedgerAccessCard'
import type { LedgerStatus, WritePreview } from '../src/api/ledger-access'
import { ApiResponseError } from '../src/api/http'
import { getGitHubStatus, resetGitHubIntegration, startGitHubConnect } from '../src/api/workspace'
import { ActivityList, canInspectLedger, canResetGitHubIntegration, getRecheckFailure, WorkspaceOverview } from '../src/components/WorkspaceOverview'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function status(
  checkedAt: string | null,
  checkStatus: NonNullable<WorkspaceGitHubStatus['github_check']>['status'] = 'healthy',
): WorkspaceGitHubStatus {
  return {
    workspace: {
      id: 'workspace-1',
      name: 'Workspace',
      integration_status: 'ready',
      integration_status_reason: null,
    },
    repository: { id: 'repository-1', full_name: 'fixture/ledger' },
    ledger_snapshot: {
      setup_status: 'completed', validation_status: 'valid', entry_path: 'main.bean',
      sidecar_main_path: 'agent_inc/main.bean', sidecar_write_dir: 'agent_inc',
      validated_revision: null, validated_at: null,
    },
    github_check: { status: checkStatus, checked_at: checkedAt, reason_code: null },
  }
}

describe('workspace overview saved GitHub health', () => {
  function renderStatus(saved: WorkspaceGitHubStatus): string {
    return renderToStaticMarkup(<WorkspaceOverview onNavigate={vi.fn()} canChat canConfigure status={saved} onStatusChange={vi.fn()} access={{ checking: true, disabled: false, refresh: vi.fn() }} />)
  }

  function renderLedger(kind: LedgerStatus['kind'], managed: boolean, connections = false, write: LedgerStatus['write_access'] = 'write',
    validation: LedgerStatus['validation'] = 'CLEAN') {
    const ledger: LedgerStatus = {
      kind, access_id: 'a'.repeat(64), management_enabled: managed, entry_path: 'ledger.bean', branch: 'main', head_sha: 'a'.repeat(40),
      checked_at: null, validation, csrf_token: 'fixture', sidecar_write_dir: managed ? 'books/agent_inc' : null,
      repository: kind === 'github' ? 'fixture/ledger' : undefined,
      installation_access: kind === 'github' ? 'write' : undefined, write_access: write,
    }
    return renderToStaticMarkup(<LedgerAccessCard ledger={ledger} onRefresh={vi.fn()} onNavigate={vi.fn()}
      manageUrl="https://github.com/settings/installations/123" onGitHubRefresh={vi.fn()}
      canChat={false} canConfigure={false} connections={connections}/>)
  }

  it('only offers approval for a complete preview of the selected ledger', () => {
    const target = { repository: 'fixture/ledger', branch: 'main', entry_path: 'main.bean' }
    const install: WritePreview = {
      ...target, kind: 'install', preview_id: 'p', head_sha: 'a'.repeat(40),
      sidecar_main_path: 'agent_inc/main.bean', sidecar_write_dir: 'agent_inc',
      include_line: 'include "agent_inc/main.bean"', file_header: '; new', existing_files: [],
    }
    const adopt: WritePreview = { ...install, kind: 'adopt', file_header: undefined, existing_files: [install.sidecar_main_path] }
    expect(canReviewWritePreview(install, target)).toBe(true)
    expect(canReviewWritePreview(adopt, target)).toBe(true)
    expect(canReviewWritePreview({ ...install, file_header: undefined }, target)).toBe(false)
    expect(canReviewWritePreview({ ...adopt, existing_files: [] }, target)).toBe(false)
    for (const mismatch of [{ repository: 'fixture/other' }, { branch: 'old' }, { entry_path: 'other.bean' }]) {
      expect(canReviewWritePreview(install, { ...target, ...mismatch })).toBe(false)
      expect(canReviewWritePreview(adopt, { ...target, ...mismatch })).toBe(false)
    }
  })

  it('keeps disconnect inside the hosted management disclosure', () => {
    const output = renderLedger('github', false)
    expect(output).toMatch(/<details class="github-access-options"><summary[^>]*>.*GitHub App.*Read and write.*Manage access.*<\/summary>.*Manage on GitHub.*Disconnect and reset.*<\/details>/)
    expect(renderLedger('local', true)).not.toContain('Disconnect and reset')
    expect(renderLedger('ssh', true)).not.toContain('Disconnect and reset')
  })

  it.each(['github', 'local', 'ssh'] as const)('has one check control and one title for %s', kind => {
    const output = renderLedger(kind, false)
    expect(output.match(/aria-label="Check again"/g)).toHaveLength(1)
    expect(output.match(/<h1>/g)).toHaveLength(1)
    const header = output.slice(0, output.indexOf('<article'))
    expect(header.includes('ledger-recheck')).toBe(kind !== 'github')
  })

  it('only links to the connected guide for an active managed ledger with MCP', () => {
    expect(renderLedger('github', true, true)).toContain('View guide')
    expect(renderLedger('github', false, true)).not.toContain('View guide')
    expect(renderLedger('github', true, true, 'write', 'UNCHECKED')).not.toContain('View guide')
    const local = renderLedger('local', false, true, 'read')
    expect(local).toContain('Read-only source')
    expect(local).toMatch(/<details>.*Source details.*filesystem permissions.*<\/details>/)
    expect(local).not.toContain('Enable writes')
  })

  it.each(['github', 'local', 'ssh'] as const)('links to the same guide on %s even without MCP or models', kind => {
    const managed = renderLedger(kind, true)
    expect(managed).toContain('View guide')
    expect(managed).not.toContain('ledger-memory__paper')
    expect(renderLedger(kind, false)).not.toContain('View guide')
    expect(renderLedger(kind, true, false, 'write', 'BALANCE_ERRORS')).toContain('View guide')
    expect(renderLedger(kind, false)).not.toContain('agent_inc')
    expect(renderLedger(kind, true, true)).not.toContain('ledger-memory__paper')
  })

  it('distinguishes installation contents, effective access, and BeanPilot write policy', () => {
    const output = renderLedger('github', false, true, 'read')
    expect(output).toContain('Read and write')
    expect(output).toMatch(/disabled="">Enable writes/)
    expect(output).toContain('Connect an MCP client')
    expect(output).not.toContain('Start a chat')
    expect(renderLedger('ssh', false, true, 'unknown')).toContain('Push access unverified')
    expect(renderLedger('local', false, true, 'read')).toContain('Read-only source')
    expect(renderLedger('ssh', false, true, 'unknown')).not.toContain('GitHub')
    expect(renderLedger('ssh', false, true, 'unknown')).toContain('remote checks push')
  })

  it.each(['BALANCE_ERRORS', 'UNCHECKED'] as const)('keeps queries and disable available for %s but blocks adoption', validation => {
    const native = renderLedger('github', false, true, 'write', validation)
    expect(native).toContain('Connect an MCP client')
    expect(native).toMatch(/disabled="">Enable writes/)
    expect(native).toContain('check again before enabling writes')
    const managed = renderLedger('github', true, true, 'write', validation)
    expect(managed).toContain('Disable writes')
    expect(managed).not.toMatch(/disabled="">Disable writes/)
  })

  it('waits for current owner access before offering write controls', () => {
    expect(renderStatus(status('2020-01-01T00:00:00.000Z'))).not.toContain('ledger-card')
  })

  it('requires a current binding version before opening a reset dialog', () => {
    const saved = { ...status(null, 'app_removed'), csrf_token: 'fixture' }
    expect(renderStatus(saved)).toMatch(/disabled="">Disconnect and reset/)
    expect(renderStatus({ ...saved, access_id: 'a'.repeat(64) })).not.toMatch(/disabled="">Disconnect and reset/)
  })

  it('offers release after failed setup only when the repository remains reserved', () => {
    const saved = status(null)
    saved.workspace.integration_status = 'failed'
    saved.csrf_token = 'fixture'
    saved.access_id = 'a'.repeat(64)
    saved.repository!.reserved = true
    expect(renderStatus(saved)).toContain('Disconnect and reset')
    saved.repository!.reserved = false
    expect(renderStatus(saved)).not.toContain('Disconnect and reset')
  })

  it('still requests the offline disable control during a temporary GitHub outage', () => {
    const saved = status(null, 'unavailable')
    expect(canInspectLedger(saved)).toBe(true)
    expect(renderStatus(saved)).toContain('workspace-github--unavailable')
    expect(canInspectLedger(status(null, 'suspended'))).toBe(false)
  })

  it.each(['unavailable', 'app_removed', 'repository_access_removed', 'suspended'] as const)('shows %s recovery without offering access', (checkStatus) => {
    const output = renderStatus(status(null, checkStatus))
    expect(output).toContain('workspace-github--' + checkStatus)
    expect(output).toContain('ledger-recovery')
    expect(output).toContain('branch-line')
    expect(output).toContain('ledger-recovery__snapshot')
    expect(output).not.toContain('approval-overview')
    expect(output).not.toContain('Enable writes')
    expect(output).not.toContain('start-item')
    if (checkStatus !== 'unavailable') {
      expect(output).toContain('Connect an installed App')
      expect(canResetGitHubIntegration(checkStatus, 'complete')).toBe(true)
    }
  })

  it('distinguishes connecting an installed App from installing it again', () => {
    const saved = status(null, 'app_removed')
    for (const integration_status of ['revoked', 'not_connected'] as const) {
      saved.workspace.integration_status = integration_status
      const html = renderStatus(saved)
      expect(html).toContain('Connect an installed App')
      expect(html).toContain('Install')
      expect(html.match(/fixture\/ledger/g)).toHaveLength(1)
    }
  })

  it.each(['installing', 'installed_unverified', 'installed_verified', 'repos_selected'] as const)(
    'can retry %s from a saved snapshot without checking a released repository', integration => {
      const saved = status(null, 'unchecked')
      saved.workspace.integration_status = integration
      saved.repository!.reserved = false
      const output = renderStatus(saved)
      expect(output).toContain('Connect an installed App')
      expect(output).toContain('Install GitHub App')
      expect(output).not.toContain('Recheck connection')
      expect(output).not.toContain('Disconnect and reset')
      expect(canInspectLedger(saved)).toBe(false)
      saved.repository!.reserved = true
      expect(renderStatus(saved)).toContain('Disconnect and reset')
    },
  )

  it('lists activity without interactive controls or internal identifiers', () => {
    const html = renderToStaticMarkup(<ActivityList events={[{
      id: 'public-event', type: 'publication', outcome: 'published', occurred_at: '2026-01-30T12:00:00Z',
      revision: 'a'.repeat(40), request_id: 'private-request', reference_id: 'private-source',
    }]}/>)
    expect(html).toContain('<time')
    expect(html).toContain('aaaaaaa')
    expect(html).not.toMatch(/<details|<summary|<button|private-|aaaaaaaa/)
  })

  it('loads a persisted snapshot without waiting for live verification only when requested', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify(status(null)), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await getGitHubStatus({ recheck: false })
    await getGitHubStatus()
    expect(fetchMock.mock.calls[0][0]).toBe('/api/github/status?recheck=false')
    expect(fetchMock.mock.calls[1][0]).toBe('/api/github/status')
  })
})

describe('workspace overview GitHub recheck errors', () => {
  it('offers owner reset when the GitHub app installation was removed', () => {
    expect(canResetGitHubIntegration('app_removed', 'idle')).toBe(true)
    expect(canResetGitHubIntegration('unavailable', 'idle')).toBe(true)
    expect(canResetGitHubIntegration('healthy', 'failed')).toBe(true)
    expect(canResetGitHubIntegration('healthy', 'idle')).toBe(false)
  })

  it('distinguishes origin, CSRF, and rate-limit rejection from GitHub failures', () => {
    expect(getRecheckFailure(new ApiResponseError('origin', 403, { code: 'csrf_origin_invalid' }))).toBe('origin')
    expect(getRecheckFailure(new ApiResponseError('csrf', 403, { code: 'csrf_token_invalid' }))).toBe('csrf')
    expect(getRecheckFailure(new ApiResponseError('limited', 429, { code: 'rate_limited' }))).toBe('rateLimit')
    expect(getRecheckFailure(new ApiResponseError('server', 503, { code: 'unavailable' }))).toBe('generic')
  })

  it('resets the current workspace binding through the CSRF-protected route', async () => {
    vi.stubGlobal('window', { location: { origin: 'http://app.example.test:3000' } })
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ reset: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const displayed = 'a'.repeat(64)
    await resetGitHubIntegration('csrf-secret', displayed)

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/github/reset')
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('include')
    expect(JSON.parse(String(init.body))).toEqual({ access_id: displayed })
    expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf-secret')
    expect(new Headers(init.headers).get('Origin')).toBe('http://app.example.test:3000')
  })

  it('does not retry a stale confirmation against a replacement selection', async () => {
    vi.stubGlobal('window', { location: { origin: 'http://app.example.test:3000' } })
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: 'BINDING_MISMATCH' }), { status: 409 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(resetGitHubIntegration('csrf-secret', 'b'.repeat(64))).rejects.toMatchObject({
      status: 409, data: { code: 'BINDING_MISMATCH' },
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})


describe('GitHub existing-installation recovery redirect', () => {
  it('requests the OAuth recovery mode and follows the server-owned redirect', async () => {
    const assign = vi.fn()
    vi.stubGlobal('window', { location: { assign } })
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      status: 'redirect', redirect_url: 'https://github.com/login/oauth/authorize?state=synthetic',
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await startGitHubConnect('reconnect')
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/github/connect?mode=reconnect')
    expect(init.credentials).toBe('include')
    expect(new Headers(init.headers).get('Accept')).toBe('application/json')
    expect(assign).toHaveBeenCalledWith('https://github.com/login/oauth/authorize?state=synthetic')
  })
})
