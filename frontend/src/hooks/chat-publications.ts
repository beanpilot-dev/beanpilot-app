import { getChatApproval } from '../api/approvals'
import type { ConversationHistory, PendingActionSummary, PublicationState } from '../api/contracts/chat'
import { ApiResponseError } from '../api/http'

export interface Publication {
  workflow_id: string
  state: PublicationState['state'] | 'unknown'
  // Only for the in-memory recovery of a lost response. An old batch is
  // settled only after every member has an actual terminal receipt.
  members?: Pick<PendingActionSummary, 'id' | 'payload_digest'>[]
  finalRead?: boolean
}
type Snapshot = Pick<ConversationHistory, 'publication_states' | 'structured_messages'>

export function isPublishing(item: Publication): boolean {
  return item.state !== 'unknown' && item.state !== 'reconciliation_required'
}

export function inaccessible(reason: unknown) {
  return reason instanceof ApiResponseError && [401, 403, 404, 410].includes(reason.status)
}

export function dispatchRefused(reason: unknown) {
  if (!(reason instanceof ApiResponseError)) return false
  const data = reason.data as { error?: { code?: string } } | null
  return reason.status === 429 || (reason.status === 400 && data?.error?.code === 'REPO_AUTH_FAILED')
}

function hasReceipt(snapshot: Snapshot, item: Publication) {
  const resolved = new Set<string>()
  for (const row of snapshot.structured_messages ?? []) {
    if (row.role !== 'assistant' || row.source !== 'pending_action_resolution') continue
    for (const block of row.blocks) {
      if (block.type !== 'pending_action_summary') continue
      const action = block.pending_action
      if (action.workflow_id === item.workflow_id) resolved.add(action.id)
    }
  }
  return !!resolved.size && (!item.members || item.members.every(member => resolved.has(member.id)))
}

// Current servers return the whole nonterminal set, even for an incremental
// message page. A missing field is not an authoritative empty set.
export function publicationSnapshot(before: Publication[], snapshot: Snapshot, fullHistory: boolean) {
  const reported = snapshot.publication_states
  if (!reported && !fullHistory) return before
  const next = new Map<string, Publication>()
  for (const item of reported ?? []) {
    const known = before.find(row => row.workflow_id === item.workflow_id)
    next.set(item.workflow_id, { ...item, members: known?.members })
  }
  for (const item of before) {
    if (next.has(item.workflow_id)) continue
    if (!fullHistory) next.set(item.workflow_id, item)
    else if ((!reported || item.members) && !hasReceipt(snapshot, item)) {
      next.set(item.workflow_id, { ...item, state: 'unknown' })
    }
  }
  return [...next.values()]
}

// An old server, a read that raced the POST, or a gap before a receipt.
// Read just that workflow. Never re-send its decision or use another
// workflow's receipt as a substitute.
export async function checkPublication(
  item: Publication, history: ConversationHistory, signal: AbortSignal, allowActive?: string,
): Promise<Publication | null> {
  const detail = await getChatApproval(item.workflow_id, signal)
  if (detail.item.conversation_id !== history.conversation.id || detail.item.id !== item.workflow_id
    || (item.members && (detail.actions.length !== item.members.length
      || !item.members.every(member => detail.actions.some(action => action.id === member.id))))) return item
  const state = detail.item.state
  if (state === 'publishing' || state === 'queued' || state === 'reconciliation_required') {
    return { ...item, state, finalRead: false }
  }
  const members = item.members
  if (state === 'active' && allowActive === item.workflow_id && members?.length) {
    // A read may beat a dispatched POST. Only a deliberate refresh or a
    // known pre-dispatch refusal can restore these same reviewed versions.
    const live = history.pending_actions?.filter(action => action.workflow_id === item.workflow_id) ?? []
    const same = (actions: PendingActionSummary[]) => actions.length === members.length &&
      members.every(member => !!member.payload_digest && actions.some(action =>
        action.id === member.id && action.state === 'active' && action.payload_digest === member.payload_digest))
    if (same(live) && same(detail.actions)) return null
  }
  if (state === 'active' || state === 'preparing' || item.finalRead) return item
  // The committed message may have appeared after this history request.
  // Read once more, then show an explicit status check if still absent.
  return { ...item, state: 'confirming_receipt', finalRead: true }
}
