import type { PendingActionSummary } from './chat'

export type ApprovalSource = 'chat' | 'mcp'
export interface ApprovalScope {
  repository_id: string
  branch: string
  revision: string
}
export type ApprovalSection = 'pending' | 'follow_up' | 'recent'
export type ApprovalState = 'active' | 'preparing' | 'queued' | 'publishing' | 'reconciliation_required'
  | 'published' | 'rejected' | 'expired' | 'invalidated' | 'failed' | 'partial' | 'unverified' | 'superseded'

export interface ApprovalItem {
  source: ApprovalSource
  id: string // chat workflow_id for all cards, MCP proposal ID
  conversation_id: string | null
  source_name: string | null // untrusted user label
  state: ApprovalState
  run_state?: 'processing' | 'waiting_for_review' | 'failed' | null
  kind: 'transaction' | 'price' | 'guide_change' | 'change_set'
  counts: { insert: number; replace: number; delete: number } | null
  created_at: string
  updated_at: string
  expires_at: string
}

export interface ApprovalSummary {
  scope: ApprovalScope
  chat_revision?: string | null // opaque invalidation marker, never a count
  status: 'ok'
  request_id: string
  pending_count: number | null // global, null when partial
  reconciliation_count: number | null
  next_expiry: string | null
  sources: ApprovalSource[]
  unavailable_sources: ApprovalSource[]
  now: string
}

export interface ApprovalList {
  scope: ApprovalScope
  status: 'ok'
  request_id: string
  items: ApprovalItem[]
  total: number | null // filtered section, null when partial
  next_cursor: string | null
  unavailable_sources: ApprovalSource[]
  now: string
}

export interface ChatApproval {
  scope: ApprovalScope
  status: 'ok'
  request_id: string
  item: ApprovalItem
  csrf_token: string
  target: { branch: string; base_head_sha: string | null; repository_id: string }
  actions: (PendingActionSummary & {
    payload_digest: string
    result_receipt: { status?: string; commit_sha?: string } | null
    failure_code: string | null
    reconciliation_required: boolean
  })[]
  now: string
}
