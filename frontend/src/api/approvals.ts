import type { ApprovalItem, ApprovalList, ApprovalSection, ApprovalSource, ApprovalSummary, ChatApproval } from './contracts/approvals'
import { apiFetch, BASE, parseJsonResponse } from './http'

const count = (value: number | null) => value === null || (Number.isSafeInteger(value) && value >= 0)
const source = (value: unknown) => value === 'chat' || value === 'mcp'
const validTime = (value: string) => typeof value === 'string' && Number.isFinite(Date.parse(value))
const safeId = (value: string) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(value)

function validItem(item: ApprovalItem) {
  return source(item.source) && safeId(item.id)
    && (item.source === 'mcp' || (!!item.conversation_id && safeId(item.conversation_id)))
    && (item.source_name == null || typeof item.source_name === 'string')
    && ['active', 'preparing', 'queued', 'publishing', 'reconciliation_required', 'published', 'rejected', 'expired',
      'invalidated', 'failed', 'partial', 'unverified', 'superseded'].includes(item.state)
    && validTime(item.created_at) && validTime(item.updated_at) && validTime(item.expires_at)
    && (!item.counts || [item.counts.insert, item.counts.replace, item.counts.delete].every(value => value != null && count(value)))
}

async function read<T extends ApprovalSummary | ApprovalList | ChatApproval>(path: string, signal: AbortSignal) {
  const response = await apiFetch(BASE + '/approvals' + path, {
    credentials: 'include', signal, redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
  })
  const data = await parseJsonResponse<T>(response)
  if (data.status !== 'ok' || !validTime(data.now) || !data.scope ||
    ![data.scope.repository_id, data.scope.branch, data.scope.revision].every(value =>
      typeof value === 'string' && value.trim())) throw new Error('Invalid approval response')
  return data
}

export async function getApprovalSummary(signal: AbortSignal) {
  const data = await read<ApprovalSummary>('/summary', signal)
  if (!count(data.pending_count) || !count(data.reconciliation_count) || !data.sources.every(source)
    || !data.unavailable_sources.every(source) || (data.next_expiry !== null && !validTime(data.next_expiry))) {
    throw new Error('Invalid approval summary')
  }
  return data
}

export async function getApprovalList(
  section: ApprovalSection,
  filter: ApprovalSource | 'all',
  cursor: string | null,
  signal: AbortSignal,
) {
  const params = new URLSearchParams({ section, source: filter, limit: '10' })
  if (cursor) params.set('cursor', cursor)
  const data = await read<ApprovalList>('?' + params, signal)
  if (!Array.isArray(data.items) || !data.items.every(item => validItem(item) && (filter === 'all' || item.source === filter))
    || !count(data.total) || !data.unavailable_sources.every(source)
    || (data.next_cursor !== null && typeof data.next_cursor !== 'string')) throw new Error('Invalid approval list')
  return data
}

export async function getChatApproval(workflowId: string, signal: AbortSignal) {
  const data = await read<ChatApproval>('/chat/' + encodeURIComponent(workflowId), signal)
  if (!validItem(data.item) || data.item.source !== 'chat' || data.item.id !== workflowId
    || data.target?.branch !== data.scope.branch || data.target.repository_id !== data.scope.repository_id
    || (data.target.base_head_sha !== null && typeof data.target.base_head_sha !== 'string')
    || !Array.isArray(data.actions) || data.actions.some(action =>
      !safeId(action.id) || action.workflow_id !== workflowId || action.conversation_id !== data.item.conversation_id)
    || new Set(data.actions.map(action => action.id)).size !== data.actions.length) {
    throw new Error('Invalid chat approval')
  }
  return data
}
