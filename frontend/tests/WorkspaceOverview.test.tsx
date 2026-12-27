import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { WorkspaceGitHubStatus } from '../src/api/contracts/workspace'
import { ApiResponseError } from '../src/api/http'
import { getGitHubStatus, resetGitHubIntegration, startGitHubConnect } from '../src/api/workspace'
import { canResetGitHubIntegration, getRecheckFailure, WorkspaceOverview } from '../src/components/WorkspaceOverview'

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
    return renderToStaticMarkup(<WorkspaceOverview status={saved} onStatusChange={vi.fn()} access={{ checking: true, disabled: false, refresh: vi.fn() }} />)
  }

  it('keeps owner memory accessible in both deployments without MCP', () => {
    const access = { disabled: true, checking: false, refresh: vi.fn() }
    const hosted = renderToStaticMarkup(<WorkspaceOverview status={status(null)} onStatusChange={vi.fn()} access={access} />)
    const standalone = renderToStaticMarkup(<WorkspaceOverview standalone access={{
      ...access, check: { branch: 'main', status: 'ready', request_id: 'test' },
    }} />)
    for (const html of [hosted, standalone]) expect(html.match(/ledger-memory__toggle/g)).toHaveLength(1)
    expect(renderStatus(status(null))).not.toContain('ledger-memory__toggle')
    expect(renderToStaticMarkup(<WorkspaceOverview standalone access={{
      ...access, check: { status: 'denied' },
    }} />)).not.toContain('ledger-memory__toggle')
  })

  it('shows the saved healthy state even after the backend freshness window expires', () => {
    const output = renderStatus(status('2020-01-01T00:00:00.000Z'))
    expect(output).toContain('workspace-github--healthy')
    expect(output).not.toContain('mcp-management__dependency')
  })

  it.each(['unchecked', 'unavailable', 'app_removed', 'repository_access_removed', 'suspended'] as const)('keeps %s visible and blocks MCP management', (checkStatus) => {
    const output = renderStatus(status(null, checkStatus))
    expect(output).not.toContain('workspace-github--healthy')
    expect(output).toContain('mcp-management__dependency')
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

    await resetGitHubIntegration('csrf-secret')

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/github/reset')
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('include')
    expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf-secret')
    expect(new Headers(init.headers).get('Origin')).toBe('http://app.example.test:3000')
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
