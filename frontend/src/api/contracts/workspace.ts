export type GitHubIntegrationStatus =
  | 'not_connected'
  | 'installing'
  | 'installed_unverified'
  | 'installed_verified'
  | 'repos_selected'
  | 'setting_up'
  | 'ready'
  | 'failed'
  | 'revoked'
  | 'suspended'

export interface WorkspaceGitHubStatus {
  access_id?: string | null
  workspace: {
    id: string
    name: string
    integration_status: GitHubIntegrationStatus
    integration_status_reason: string | null
  }
  repository?: {
    id: string
    full_name: string
    reserved?: boolean
    default_branch?: string | null
  } | null
  ledger_snapshot?: {
    setup_status: string
    entry_path: string | null
    sidecar_main_path: string | null
    sidecar_write_dir: string | null
    validation_status: string | null
    validated_revision: string | null
    validated_at: string | null
  } | null
  github_check?: {
    status: 'unchecked' | 'healthy' | 'app_removed' | 'suspended' | 'repository_access_removed' | 'unavailable'
    checked_at: string | null
    reason_code: string | null
  }
  manage_url?: string | null
  csrf_token?: string
}

export interface WorkspaceActivityEvent {
  id: string
  type: 'github_check' | 'mcp_connection' | 'publication' | 'ledger_access'
  outcome: 'healthy' | 'recovered' | 'app_removed' | 'suspended' | 'access_removed' | 'unavailable' | 'connected' | 'revoked' | 'published' | 'read_only' | 'installed' | 'adopted' | 'disabled'
  occurred_at: string
  request_id: string | null
  reference_id: string | null
  revision: string | null
}

export interface GitHubConnectResponse {
  status: 'redirect'
  redirect_url: string
  request_id?: string
}
