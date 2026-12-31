import type { WorkspaceGitHubStatus, WorkspaceActivityEvent, GitHubConnectResponse } from './contracts/workspace'
import { apiFetch, BASE, parseJsonResponse } from './http'

export async function getGitHubStatus(options: { recheck?: boolean } = {}): Promise<WorkspaceGitHubStatus> {
  const query = options.recheck === false ? '?recheck=false' : ''
  const res = await apiFetch(`${BASE}/github/status${query}`, { credentials: 'include' })
  return parseJsonResponse<WorkspaceGitHubStatus>(res)
}

export async function recheckGitHubStatus(csrfToken: string): Promise<WorkspaceGitHubStatus> {
  const res = await apiFetch(`${BASE}/github/recheck`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrfToken,
      Origin: window.location.origin,
    },
    body: JSON.stringify({}),
  })
  return parseJsonResponse<WorkspaceGitHubStatus>(res)
}

export async function resetGitHubIntegration(csrfToken: string, accessId: string): Promise<void> {
  const res = await apiFetch(`${BASE}/github/reset`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrfToken,
      Origin: window.location.origin,
    },
    body: JSON.stringify({ access_id: accessId }),
  })
  await parseJsonResponse<{ reset: boolean }>(res)
}

export async function getWorkspaceActivity(signal?: AbortSignal): Promise<WorkspaceActivityEvent[]> {
  const res = await apiFetch(`${BASE}/workspace/activity?limit=20`, { credentials: 'include', signal })
  const data = await parseJsonResponse<{ events: WorkspaceActivityEvent[] }>(res)
  return data.events
}

export async function startGitHubConnect(mode: "install" | "reconnect" = "install"): Promise<void> {
  const res = await apiFetch(`${BASE}/github/connect?mode=${mode}`, {
    credentials: 'include',
    headers: { Accept: 'application/json' },
  })
  const data = await parseJsonResponse<GitHubConnectResponse>(res)
  window.location.assign(data.redirect_url)
}
