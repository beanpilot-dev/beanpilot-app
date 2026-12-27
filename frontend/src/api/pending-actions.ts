import type { PendingActionResolutionResponse } from './contracts/chat'
import { apiFetch, BASE, parseJsonResponse } from './http'

export async function confirmPendingAction(
  conversationId: string,
  pendingActionId: string,
  clientRequestId: string,
): Promise<PendingActionResolutionResponse> {
  void conversationId
  const res = await apiFetch(`${BASE}/pending-actions/${pendingActionId}/confirm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idempotency_key: clientRequestId }),
    credentials: 'include',
  })
  return parseJsonResponse<PendingActionResolutionResponse>(res)
}

export async function confirmWorkflowPendingActions(
  workflowId: string,
  clientRequestId: string,
): Promise<PendingActionResolutionResponse> {
  const res = await apiFetch(`${BASE}/workflows/${workflowId}/confirm-all`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idempotency_key: clientRequestId }),
    credentials: 'include',
  })
  return parseJsonResponse<PendingActionResolutionResponse>(res)
}

export async function discardPendingAction(
  conversationId: string,
  pendingActionId: string,
  clientRequestId: string,
): Promise<PendingActionResolutionResponse> {
  void conversationId
  const res = await apiFetch(`${BASE}/pending-actions/${pendingActionId}/discard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idempotency_key: clientRequestId }),
    credentials: 'include',
  })
  return parseJsonResponse<PendingActionResolutionResponse>(res)
}

export async function discardWorkflowPendingActions(
  workflowId: string,
  clientRequestId: string,
): Promise<PendingActionResolutionResponse> {
  const res = await apiFetch(`${BASE}/workflows/${workflowId}/discard-all`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idempotency_key: clientRequestId }),
    credentials: 'include',
  })
  return parseJsonResponse<PendingActionResolutionResponse>(res)
}

export async function requestWorkflowPendingActionChanges(
  workflowId: string,
  instructions: string,
  clientRequestId: string,
): Promise<PendingActionResolutionResponse> {
  const res = await apiFetch(`${BASE}/workflows/${workflowId}/request-changes-all`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ instructions, idempotency_key: clientRequestId }),
    credentials: 'include',
  })
  return parseJsonResponse<PendingActionResolutionResponse>(res)
}

export async function requestPendingActionChanges(
  conversationId: string,
  pendingActionId: string,
  instructions: string,
  clientRequestId: string,
): Promise<PendingActionResolutionResponse> {
  void conversationId
  const res = await apiFetch(`${BASE}/pending-actions/${pendingActionId}/request-changes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ instructions, idempotency_key: clientRequestId }),
    credentials: 'include',
  })
  return parseJsonResponse<PendingActionResolutionResponse>(res)
}
