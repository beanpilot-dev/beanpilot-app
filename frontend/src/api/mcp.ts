import { ledgerStatuses } from './contracts/app'
import type { McpBinding, McpProposalReview, McpConnectionSummary, McpLedger } from './contracts/mcp'
import { apiFetch, BASE, browserCsrf, parseJsonResponse } from './http'

export async function getMcpProposal(id: string, signal?: AbortSignal) {
  const response = await apiFetch(`${BASE}/mcp/proposals/${encodeURIComponent(id)}`, {
    credentials: 'include', signal, redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
  })
  const body = await parseJsonResponse<{ proposal: McpProposalReview; csrf_token: string; now?: string }>(response)
  if (body.proposal?.id !== id || typeof body.proposal.target?.branch !== 'string'
    || typeof body.proposal.target.base_head_sha !== 'string') throw new Error('Invalid MCP approval')
  return { ...body, now: body.now ?? response.headers.get('date') }
}

export async function approveMcpProposal(id: string, csrfToken: string): Promise<{ proposal: McpProposalReview; operation: McpProposalReview['operation'] }> {
  const response = await apiFetch(`${BASE}/mcp/proposals/${encodeURIComponent(id)}/approve`, {
    method: 'POST',
    credentials: 'include', redirect: 'error', cache: 'no-store', referrerPolicy: 'origin',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': browserCsrf(csrfToken) },
    body: JSON.stringify({ idempotency_key: createBrowserIdempotencyKey() }),
  })
  return parseJsonResponse(response)
}

function createBrowserIdempotencyKey(): string {
  const browserCrypto = globalThis.crypto
  if (typeof browserCrypto?.randomUUID === 'function') return `browser_${browserCrypto.randomUUID()}`
  if (typeof browserCrypto?.getRandomValues !== 'function') throw new Error('Secure random number generation is unavailable')
  const bytes = browserCrypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `browser_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export async function rejectMcpProposal(id: string, csrfToken: string): Promise<{ proposal: McpProposalReview }> {
  const response = await apiFetch(`${BASE}/mcp/proposals/${encodeURIComponent(id)}/reject`, {
    method: 'POST',
    credentials: 'include', redirect: 'error', cache: 'no-store', referrerPolicy: 'origin',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': browserCsrf(csrfToken) },
    body: JSON.stringify({}),
  })
  return parseJsonResponse(response)
}

export async function getMcpLedger(signal: AbortSignal): Promise<McpLedger> {
  const response = await apiFetch(`${BASE}/mcp/ledger`, {
    credentials: 'include', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', signal,
  })
  const ledger = await parseJsonResponse<McpLedger>(response)
  const { status, binding, capabilities } = ledger
  if (typeof ledger.request_id !== 'string'
    || (status !== 'unavailable' && !ledgerStatuses.includes(status))
    || (status !== 'unavailable' && !binding)
    || (binding !== null && ![binding?.source_id, binding?.branch, binding?.config_version].every(value => typeof value === 'string' && value))
    || typeof capabilities?.developer_token !== 'boolean' || typeof capabilities.oauth !== 'boolean'
    || !Array.isArray(capabilities.scopes) || !Array.isArray(capabilities.tools)) {
    throw new Error('Invalid ledger status')
  }
  return ledger
}

export async function getMcpConnections(): Promise<{ csrf_token: string; connections: McpConnectionSummary[]; guide_binding?: string | null }> {
  const response = await apiFetch(`${BASE}/mcp/connections`, { credentials: 'include' })
  return parseJsonResponse(response)
}

export async function createMcpConnection(csrfToken: string, label: string, binding: McpBinding): Promise<{ connection: McpConnectionSummary }> {
  const response = await apiFetch(`${BASE}/mcp/connections`, {
    method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, Origin: window.location.origin },
    body: JSON.stringify({ label: label.trim(), expected_binding: binding }),
  })
  return parseJsonResponse(response)
}

export async function revokeMcpConnection(connectionId: string, csrfToken: string): Promise<{ revoked: boolean }> {
  const response = await apiFetch(`${BASE}/mcp/connections/${encodeURIComponent(connectionId)}/revoke`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, Origin: window.location.origin },
    body: JSON.stringify({}),
  })
  return parseJsonResponse(response)
}

export async function renameMcpConnection(connectionId: string, csrfToken: string, label: string): Promise<{ connection: McpConnectionSummary }> {
  const response = await apiFetch(`${BASE}/mcp/connections/${encodeURIComponent(connectionId)}`, {
    method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ label: label.trim() }),
  })
  return parseJsonResponse(response)
}

export async function deleteMcpConnection(connectionId: string, csrfToken: string): Promise<{ deleted: boolean }> {
  const response = await apiFetch(`${BASE}/mcp/connections/${encodeURIComponent(connectionId)}`, {
    method: 'DELETE', credentials: 'include', headers: { 'X-CSRF-Token': csrfToken },
  })
  return parseJsonResponse(response)
}

export async function issueMcpDeveloperToken(connectionId: string, csrfToken: string, options: { scopes?: string[]; expires_in_days?: number } = {}): Promise<{ token: string; expires_at: string; scopes: string[] }> {
  const response = await apiFetch(`${BASE}/mcp/connections/${encodeURIComponent(connectionId)}/developer-token`, {
    method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, Origin: window.location.origin },
    body: JSON.stringify(options),
  })
  return parseJsonResponse(response)
}

export async function getMcpSetup(id: string): Promise<import('./contracts/mcp').McpSetup> {
  return parseJsonResponse(await apiFetch(`${BASE}/mcp/connections/${encodeURIComponent(id)}/setup`, { credentials: 'include' }))
}
export async function createMcpOAuthClient(id: string, csrf: string, input: { name: string; redirect_uri: string; access: 'read' | 'reviewed_write'; client_type: 'cloud' | 'public' }): Promise<import('./contracts/mcp').McpOAuthCredentials> {
  return parseJsonResponse(await apiFetch(`${BASE}/mcp/connections/${encodeURIComponent(id)}/oauth-clients`, {
    method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(input),
  }))
}
export async function changeMcpOAuthClient(id: string, clientId: string, csrf: string, action: 'rotate' | 'revoke'): Promise<import('./contracts/mcp').McpOAuthCredentials> {
  return parseJsonResponse(await apiFetch(`${BASE}/mcp/connections/${encodeURIComponent(id)}/oauth-clients/${encodeURIComponent(clientId)}/${action}`, {
    method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: '{}',
  }))
}
export async function revokeMcpToken(id: string, tokenId: string, csrf: string): Promise<void> {
  await parseJsonResponse(await apiFetch(`${BASE}/mcp/connections/${encodeURIComponent(id)}/developer-token/${encodeURIComponent(tokenId)}/revoke`, {
    method: 'POST', credentials: 'include', headers: { 'X-CSRF-Token': csrf },
  }))
}
export async function getMcpConsentContext(query: string): Promise<{ client_name: string; connection_name: string; repository_name: string; branch: string; scopes: string[] }> {
  return parseJsonResponse(await apiFetch(`${BASE}/mcp/oauth/consent-context`, {
    method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ oauth_query: query }),
  }))
}

export async function undoMcpGuide(id: string, csrfToken: string): Promise<{ proposal: McpProposalReview }> {
  const response = await apiFetch(`${BASE}/mcp/proposals/${encodeURIComponent(id)}/undo`, {
    method: 'POST', credentials: 'include', redirect: 'error', cache: 'no-store', referrerPolicy: 'origin',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': browserCsrf(csrfToken) },
    body: JSON.stringify({}),
  })
  return parseJsonResponse(response)
}
