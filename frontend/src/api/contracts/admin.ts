export interface AdminAvailability {
  available: boolean
}

export interface AdminUsageTotals {
  user_id: string
  tokens: number
  duration_ms: number
  unknown_token_events: number
  event_count: number
}

export interface AdminUserSummary {
  id: string
  name: string
  email: string
  locale: string | null
  created_at: string
  latest_session_at: string | null
  workspace: {
    id: string
    name: string | null
    integration_status: string | null
    integration_status_reason: string | null
  } | null
  activation_state: string
  invite_requested_at: string | null
  usage: AdminUsageTotals
}

export interface AdminUsageEvent {
  id: string
  user_id: string
  workspace_id: string | null
  conversation_id: string | null
  agent_run_id: string | null
  request_id: string | null
  event_type: string
  quantity: number | null
  unit: string
  model: string | null
  status: string
  metadata: Record<string, unknown>
  created_at: string
}

export interface AdminDailyUsage {
  day: string
  event_type: string
  unit: string
  quantity: number
  event_count: number
}

export interface AdminRunSummary {
  id: string
  user_id: string
  conversation_id: string
  workspace_id: string | null
  status: string
  phase: string | null
  request_id: string | null
  failure_code: string | null
  failure_message: string | null
  started_at: string | null
  ended_at: string | null
  created_at: string
}

export interface AdminHealth {
  database: { status: string; duration_ms: number }
  migrations: { latest_required_at: number }
  feature_flags: Record<string, boolean>
  agent_core: Record<string, unknown>
}
