import type { StandaloneWorkspace } from './app'

export interface McpBinding {
  source_id: string
  branch: string
  config_version: string
}

export interface McpCapabilities {
  developer_token: boolean
  oauth: boolean
  scopes: string[]
  tools: string[]
}

export interface McpLedger {
  management_enabled?: boolean
  status: StandaloneWorkspace['status'] | 'unavailable'
  request_id: string
  binding: McpBinding | null
  capabilities: McpCapabilities
}

export interface McpProposalReview {
  id: string
  status: string
  action_type: string
  schema_version: string
  digest: string
  review_revision?: string | null
  review: Record<string, unknown> | null
  target: { repository_id: string; branch: string; base_head_sha: string; config_revision: string }
  failure_code: string | null
  created_at: string
  expires_at: string
  approval_url: string
  operation: { id: string; status: string; receipt: Record<string, unknown> | null; failure_code: string | null } | null
}

export interface McpConnectionSummary {
  id: string; label: string | null; status: string; branch: string; repository_id: string | null; binding?: McpBinding; resource: string; endpoint: string; created_at: string; revoked_at: string | null
}

export interface McpOAuthClient {
  client_id: string; name: string; redirect_uris: string[]; scopes: string[];
  auth_method: string; status: 'configured' | 'authorized' | 'revoked'; created_at: string
}
export interface McpSetup {
  oauth_available: boolean; documentation_url: string | null; endpoint: string; last_used_at: string | null;
  clients: McpOAuthClient[];
  tokens: { id: string; token_prefix: string; scopes: string[]; created_at: string; expires_at: string; revoked_at: string | null; status: 'active' | 'expired' | 'revoked' }[]
}
export interface McpOAuthCredentials { client_id: string; client_secret: string | null }
