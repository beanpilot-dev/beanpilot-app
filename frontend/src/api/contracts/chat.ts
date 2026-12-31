export interface Conversation {
  id: string
  name: string
  tag: string | null
  account_whitelist: string[] | null
  pending_action_count?: number
  created_at: string
}

export interface SpendingRow {
  account: string
  total: string
}

export interface ConversationStats {
  conversation: Conversation
  spending: SpendingRow[]
  error: string | null
}

export interface ConversationStatsResponse {
  status?: 'ok' | 'error'
  conversation: Conversation
  spending?: SpendingRow[]
  rows?: SpendingRow[]
  error?: {
    code?: string
    message?: string
    request_id?: string
  } | string | null
}

interface ReconciliationPreviewFields {
  account?: string | null
  observed_date?: string | null
  cutoff?: string | null
  assertion_date?: string | null
  current_balance?: string | null
  target_balance?: string | null
  adjustment?: string | null
  adjustment_account?: string | null
  assertion_status?: string | null
  warning?: string | null
  generated_statements?: string | null
}

interface PendingActionPreviewItem extends ReconciliationPreviewFields {
  operation_index?: number
  kind?: string | null
  type?: string
  title?: string | null
  summary?: string
  diff?: string
}

export interface PendingActionDisplaySummary extends ReconciliationPreviewFields {
  items?: PendingActionPreviewItem[]
  review?: Record<string, unknown>
  impact?: unknown
  target_files?: string[]
  base_head_sha?: string
  kind?: string | null
  title?: string | null
  summary?: string | null
  description?: string | null
  diff?: string | null
  patch?: string | null
  validation_summary?: string | null
  affected_files?: string[] | null
  mode?: string | null
  adjustment_direction?: string | null
  removed_directive?: string | null
  deletion_classification?: string | null
  transaction_ref?: string | null
  revision_fingerprint?: string | null
  source_path?: string | null
  source_start_line?: number | null
  source_end_line?: number | null
  risk?: string | null
}

export interface PendingActionSummary {
  /** In-memory deadline derived from the server clock. Never sent to a decision endpoint. */
  localDeadline?: number
  id: string
  conversation_id?: string | null
  workflow_id?: string | null
  payload_digest?: string
  state?: 'pending' | 'awaiting_approval' | 'active' | 'claimed' | 'applied' | 'confirmed' | 'discarded' | 'superseded' | 'expired' | 'failed' | string
  action_type?: string | null
  title?: string | null
  summary?: string | null
  description?: string | null
  diff?: string | null
  patch?: string | null
  display_summary?: PendingActionDisplaySummary | string | null
  validation_summary?: string | null
  integrity_digest?: string | null
  action_digest?: string | null
  expires_at?: string | null
  created_at?: string | null
  resolved_at?: string | null
  updated_at?: string | null
  target_message_id?: string | null
  target_block_id?: string | null
  metadata?: Record<string, unknown> | null
}

// A publication may be running without a model run or an active preview.
export interface PublicationState {
  workflow_id: string
  state: 'publishing' | 'queued' | 'confirming_receipt' | 'reconciliation_required'
}

export interface PendingActionResolutionResponse {
  now?: string
  publication_states?: PublicationState[]
  status: 'confirmed' | 'discarded' | 'superseded' | 'running' | 'succeeded' | 'failed' | string
  summary?: {
    total?: number
    applied?: number
    failed?: number
    skipped?: number
  }
  results?: Array<{
    pending_action_id: string
    status: string
    receipt?: Record<string, unknown> | null
    error?: {
      code?: string
      message?: string
      request_id?: string
    }
  }>
  conversation?: Conversation
  messages?: PersistedHistoryMessage[]
  structured_messages?: StructuredConversationMessage[]
  agent_runs?: AgentRunSummary[]
  pending_actions?: PendingActionSummary[]
  active_pending_action?: PendingActionSummary | null
  requires_user_input?: boolean
  last_client_request_id?: string | null
  updated_at?: string | null
  message?: string | null
  request_id?: string | null
}

export interface ChatChunk {
  now?: string
  publication_states?: PublicationState[]
  is_task_complete: boolean
  require_user_input: boolean
  content: string
  review_id?: string
  guide?: unknown
  diff?: string
  type?: 'guide_updated' | 'guide_unknown' | 'guide_skipped' | 'guide_review' | 'guide_unchanged' | 'error' | 'fatal' | 'history_snapshot' | 'conversation_created' | 'conversation_title_updated' | 'activity' | 'run_status' | 'processing_state' | 'approval_required' | 'awaiting_approval' | 'pending_action' | 'tool_detail'
  messages?: PersistedHistoryMessage[]
  structured_messages?: StructuredConversationMessage[]
  agent_runs?: AgentRunSummary[]
  run?: AgentRunSummary
  pending_action?: PendingActionSummary
  pending_actions?: PendingActionSummary[]
  active_pending_action?: PendingActionSummary | null
  conversation?: Conversation
  code?: string
  message?: string
  details?: unknown
  request_id?: string
  event_id?: string
  run_id?: string
  sequence?: number
  category?: string
  state?: string
  phase?: string
  actor?: string
  task_id?: string
  visibility?: 'timeline' | 'details' | 'internal'
  display_key?: string
  display_args?: Record<string, unknown>
  fallback_text?: string
  safe_detail_summary?: string
  label?: string
  processing_state?: ProcessingStateName
  title?: string
  detail?: string
  outcome_summary?: string
  summary?: string
  ledger_mutation_state?: string
  requires_user_action?: boolean
}

export type ProcessingStateName =
  | 'starting'
  | 'syncing_workspace'
  | 'validating_ledger'
  | 'working'
  | 'waiting_for_review'
  | 'applying_changes'
  | 'completed'
  | 'failed'

export interface ProcessingState {
  state: ProcessingStateName
  ledgerMutationState?: LedgerMutationState | null
  title?: string | null
  detail?: string | null
  summary?: string | null
}

export type LedgerMutationState =
  | 'read_only'
  | 'draft_created'
  | 'waiting_for_review'
  | 'applying_changes'
  | 'committed'
  | 'reverted_or_failed_safely'

export interface PersistedHistoryMessage {
  role?: string
  content?: unknown
}

export type ConversationBlock =
  | { id: string; type: 'text'; text: string }
  | { id: string; type: 'markdown'; text: string }
  | { id: string; type: 'transaction_preview'; text: string; pending_action?: PendingActionSummary | null; pending_action_id?: string | null }
  | { id: string; type: 'batch_preview'; text: string; pending_action?: PendingActionSummary | null; pending_action_id?: string | null }
  | { id: string; type: 'pending_action_summary'; text?: string | null; pending_action: PendingActionSummary }
  | { id: string; type: 'report'; text: string }
  | { id: string; type: 'notice'; tone: 'info' | 'warning' | 'error'; text: string }
  | {
      id: string
      type: 'ui_action'
      action: 'confirm' | 'request_changes' | 'edit_before_commit' | 'cancel'
      text: string
      pending_action_id?: string
      target_message_id?: string
      target_block_id?: string
    }

export interface StructuredConversationMessage {
  id: string
  conversation_id: string
  sequence: number
  role: 'user' | 'assistant' | 'system' | 'tool'
  blocks: ConversationBlock[]
  content: string | null
  source: string | null
  stored_tool_run?: { id: string; workflow_id: string | null; status: 'succeeded' | 'failed' }
  created_at: string
  updated_at: string
}

export interface AgentRunActivity {
  id?: string
  run_id: string
  event_id: string
  sequence: number
  category: string
  state: string
  phase: string | null
  actor: string | null
  task_id: string | null
  visibility: 'timeline' | 'details' | 'internal'
  display_key: string | null
  display_args: Record<string, unknown>
  fallback_text?: string | null
  safe_detail_summary: string | null
  created_at?: string
  updated_at?: string
}

export interface AgentRunSummary {
  id: string
  workflow_id?: string | null
  conversation_id: string
  triggering_message_id: string | null
  triggering_action_id: string | null
  final_assistant_message_id: string | null
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | string
  phase: string | null
  client_request_id: string | null
  request_id: string | null
  context_manifest: Record<string, unknown>
  failure_code: string | null
  failure_message: string | null
  failure_metadata: Record<string, unknown>
  started_at: string | null
  ended_at: string | null
  created_at: string
  updated_at: string
  activities?: AgentRunActivity[]
}

export interface ConversationHistory {
  now?: string
  publication_states?: PublicationState[]
  history_page?: { after: number; anchor_id: string | null; has_more: boolean; revision: string }
  conversation: Conversation
  messages: PersistedHistoryMessage[]
  structured_messages?: StructuredConversationMessage[]
  agent_runs?: AgentRunSummary[]
  pending_actions?: PendingActionSummary[]
  active_pending_action?: PendingActionSummary | null
  requires_user_input: boolean
  last_client_request_id: string | null
  updated_at: string | null
}
