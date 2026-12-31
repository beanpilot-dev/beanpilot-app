import type { PendingActionResolutionResponse, PendingActionSummary } from './contracts/chat'
import { apiFetch, BASE, browserCsrf, parseJsonResponse } from './http'

async function postDecision(path: string, body: object, csrf?: string) {
  const response = await apiFetch(BASE + path, {
    method: 'POST', credentials: 'include', redirect: 'error', cache: 'no-store', referrerPolicy: 'origin',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': browserCsrf(csrf) },
    body: JSON.stringify(body),
  })
  return parseJsonResponse<PendingActionResolutionResponse>(response)
}

// Old multi-action workflows are separate sealed writes. Bind every decision
// to exactly the ordered members displayed to the user, never to a live query.
function reviewedMembers(workflowId: string, actions: PendingActionSummary[]) {
  if (actions.length < 2 || new Set(actions.map(action => action.id)).size !== actions.length) {
    throw new Error('Invalid workflow members')
  }
  return actions.map(({ id, workflow_id, payload_digest }) => {
    if (!id || !payload_digest || workflow_id !== workflowId) throw new Error('Missing workflow proof')
    return { id, payload_digest }
  })
}

export async function confirmPendingAction(
  conversationId: string,
  pendingActionId: string,
  clientRequestId: string,
  csrf?: string,
): Promise<PendingActionResolutionResponse> {
  void conversationId
  return postDecision(`/pending-actions/${encodeURIComponent(pendingActionId)}/confirm`, { idempotency_key: clientRequestId }, csrf)
}

export async function confirmWorkflowPendingActions(
  workflowId: string,
  clientRequestId: string,
  actions: PendingActionSummary[],
  csrf?: string,
): Promise<PendingActionResolutionResponse> {
  return postDecision(`/workflows/${encodeURIComponent(workflowId)}/confirm-all`, {
    idempotency_key: clientRequestId, reviewed_members: reviewedMembers(workflowId, actions),
  }, csrf)
}

export async function discardPendingAction(
  conversationId: string,
  pendingActionId: string,
  clientRequestId: string,
  csrf?: string,
): Promise<PendingActionResolutionResponse> {
  void conversationId
  return postDecision(`/pending-actions/${encodeURIComponent(pendingActionId)}/discard`, { idempotency_key: clientRequestId }, csrf)
}

export async function discardWorkflowPendingActions(
  workflowId: string,
  clientRequestId: string,
  actions: PendingActionSummary[],
  csrf?: string,
): Promise<PendingActionResolutionResponse> {
  return postDecision(`/workflows/${encodeURIComponent(workflowId)}/discard-all`, {
    idempotency_key: clientRequestId, reviewed_members: reviewedMembers(workflowId, actions),
  }, csrf)
}

export async function requestWorkflowPendingActionChanges(
  workflowId: string,
  instructions: string,
  clientRequestId: string,
  actions: PendingActionSummary[],
): Promise<PendingActionResolutionResponse> {
  return postDecision(`/workflows/${encodeURIComponent(workflowId)}/request-changes-all`, {
    instructions, idempotency_key: clientRequestId, reviewed_members: reviewedMembers(workflowId, actions),
  })
}

export async function requestPendingActionChanges(
  conversationId: string,
  pendingActionId: string,
  instructions: string,
  clientRequestId: string,
): Promise<PendingActionResolutionResponse> {
  void conversationId
  return postDecision(`/pending-actions/${encodeURIComponent(pendingActionId)}/request-changes`, { instructions, idempotency_key: clientRequestId })
}
