import type { WorkspaceGitHubStatus } from './workspace'

export interface WelcomeConversation {
  id: string
  name: string
}

export interface LedgerConfig {
  workspace_id: string
  repository_id: string
  beancount_entry_path: string | null
  sidecar_main_path: string | null
  sidecar_write_dir: string | null
  setup_status: string
  validation_status: string | null
  validated_head_sha: string | null
  validation_error_code: string | null
}

export interface SetupAttempt {
  id: string
  status: 'active' | 'completed' | 'cancelled' | 'abandoned' | 'failed' | 'stale'
  stage: string
  selected_entry_path: string | null
  sidecar_main_path: string | null
  sidecar_write_dir: string | null
  expected_head_sha: string | null
  validated_head_sha: string | null
  last_error_code: string | null
  discovery_result: OnboardingDiscoveryResult | null
  preview_result: OnboardingPreviewResult | null
}

export interface OnboardingStatus {
  access_id: string
  workspace: WorkspaceGitHubStatus['workspace']
  csrf_token: string
  reserved_repository?: { full_name: string } | null
  repository?: { full_name: string; branch: string; contents: 'read' | 'write'; user_permission: 'read' | 'write' | null } | null
  ledger_config: LedgerConfig | null
  setup_attempt: SetupAttempt | null
  welcome_conversation?: WelcomeConversation | null
}

export interface OnboardingCandidate {
  path: string
  confidence?: number
  reason?: string
  reasons?: string[]
  validation?: {
    status?: string
    checks?: Record<string, unknown>
    error_code?: string | null
  }
}

export interface SidecarStatus {
  status: 'configured' | 'missing' | string
  include_line: string
  sidecar_main_path: string
  sidecar_write_dir: string
}

export interface OnboardingDiscoveryResult {
  ready?: boolean
  validation_status?: string
  status: 'ok' | 'error' | string
  discovery_status:
    | 'clean_repo'
    | 'one_candidate'
    | 'multiple_candidates'
    | 'no_candidate'
    | 'repo_unreachable'
    | 'repo_auth_failed'
    | 'invalid_request'
    | string
  head_sha: string | null
  stale?: boolean
  selected_entry_path?: string | null
  candidates?: OnboardingCandidate[]
  sidecar?: SidecarStatus | null
  events?: Array<{ code: string; severity?: string }>
  error?: { code?: string | null; message?: string | null } | null
  request_id?: string | null
  setup_attempt?: SetupAttempt
  welcome_conversation?: WelcomeConversation | null
}

export interface OnboardingPreviewResult {
  repository: string
  preview_id: string
  branch: string
  initial_files: Record<string, string>
  status: 'preview' | 'error' | string
  operation?: 'initialize_ledger'
  head_sha?: string | null
  entry_path?: string | null
  sidecar_main_path?: string | null
  sidecar_write_dir?: string | null
  include_line?: string | null
  ledger_title?: string | null
  operating_currency?: string | null
  changes?: Array<Record<string, unknown>>
  events?: Array<{ code: string; severity?: string }>
  code?: string | null
  request_id?: string | null
  setup_attempt?: SetupAttempt
}

export interface OnboardingConfirmResult {
  status: 'success' | 'stale' | 'validation_failed' | 'dependency_unavailable' | 'error' | string
  operation?: 'initialize_ledger'
  head_sha?: string | null
  expected_head_sha?: string | null
  entry_path?: string | null
  sidecar_main_path?: string | null
  sidecar_write_dir?: string | null
  code?: string | null
  message?: string | null
  request_id?: string | null
  welcome_conversation?: WelcomeConversation | null
}
