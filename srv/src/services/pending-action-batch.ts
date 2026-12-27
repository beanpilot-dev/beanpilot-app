import {
  claimPendingAction,
  failActivePendingAction,
  markClaimReconciliationRequired,
  setWorkflowTerminalStatus,
  type PendingActionRecord,
} from "../db/workflows.js";
import {
  continuationFromAction,
  requireClaimId,
  type PendingActionApplicationResult,
  type PendingActionContinuation,
} from "./pending-action-application.js";
import {
  appendPendingActionBatchUserReceipts,
  appendPendingActionResolutionMessage,
  terminalReceiptText,
  userReceiptText,
} from "./pending-action-history.js";

type BatchActionStatus = "applied" | "discarded" | "failed" | "already_resolved" | "in_progress" | "not_claimable" | "skipped";

export interface BatchActionResult {
  pending_action_id: string;
  status: BatchActionStatus;
  receipt?: Record<string, unknown> | null;
  error?: { code: string; message: string; request_id: string };
}

interface BatchConfirmationInput {
  workflowId: string;
  userId: string;
  workspaceId: string;
  requestId: string;
  resolutionIdempotencyKey: string;
  actions: PendingActionRecord[];
  activeActions: PendingActionRecord[];
  apply(action: PendingActionRecord): Promise<PendingActionApplicationResult>;
}

const defaultDependencies = {
  claimPendingAction,
  failActivePendingAction,
  markClaimReconciliationRequired,
  setWorkflowTerminalStatus,
  appendPendingActionBatchUserReceipts,
  appendPendingActionResolutionMessage,
};

export type BatchConfirmationDependencies = typeof defaultDependencies;

/** Run an authorized, prechecked batch in workflow order. A duplicate claim
 * never dispatches, even when its idempotency key matches this review. */
export async function confirmActiveBatch(
  input: BatchConfirmationInput,
  deps: BatchConfirmationDependencies = defaultDependencies,
) {
  const { workflowId, workspaceId, userId, resolutionIdempotencyKey, requestId } = input;
  const claimScope = { workspaceId, userId, resolutionIdempotencyKey };
  const activeIds = new Set(input.activeActions.map((action) => action.id));
  const results: BatchActionResult[] = [];
  let continuation: PendingActionContinuation | null = null;
  let stopped = false;
  let authorizationDenied = false;
  await deps.appendPendingActionBatchUserReceipts({
    actions: input.activeActions,
    actionKind: "confirm",
    textForAction: (_action, index, total) => userReceiptText("confirm", index, total),
  });

  for (const action of input.actions) {
    if (!activeIds.has(action.id)) {
      const status = batchStatusForResolvedAction(action);
      results.push({ pending_action_id: action.id, status, receipt: action.result_receipt });
      if (status !== "applied" && status !== "already_resolved") stopped = true;
      continue;
    }
    if (authorizationDenied) {
      // This claim was released before dispatch. Keep the rest available
      // for a new confirmation after access is restored.
      results.push({ pending_action_id: action.id, status: "skipped" });
      continue;
    }
    if (stopped) {
      const skipped = action.state === "applying" || action.state === "claimed"
        ? await deps.markClaimReconciliationRequired({
          actionId: action.id, workspaceId, claimId: requireClaimId(action), reason: "UPSTREAM_ACTION_FAILED",
        })
        : await deps.failActivePendingAction({
          ...claimScope, actionId: action.id, failureCode: "UPSTREAM_ACTION_FAILED", updateWorkflowStatus: false,
        });
      if (skipped) {
        await deps.appendPendingActionResolutionMessage({ action: skipped, text: terminalReceiptText(skipped) });
      }
      results.push({ pending_action_id: action.id, status: "skipped" });
      continue;
    }

    const claim = await deps.claimPendingAction({ ...claimScope, actionId: action.id });
    if (!claim.action) {
      results.push({
        pending_action_id: action.id,
        status: "failed",
        error: { code: "NOT_FOUND", message: "Pending action not found", request_id: requestId },
      });
      stopped = true;
      continue;
    }
    if (claim.status === "already_resolved") {
      const status = batchStatusForResolvedAction(claim.action);
      results.push({ pending_action_id: claim.action.id, status, receipt: claim.action.result_receipt });
      stopped = status !== "applied" && status !== "already_resolved";
      await deps.appendPendingActionResolutionMessage({ action: claim.action, text: terminalReceiptText(claim.action) });
      continue;
    }
    if (claim.status !== "claimed") {
      results.push(claim.status === "in_progress"
        ? { pending_action_id: claim.action.id, status: "in_progress", receipt: claim.action.result_receipt }
        : { pending_action_id: claim.action.id, status: "not_claimable" });
      stopped = true;
      continue;
    }

    const result = await input.apply(claim.action);
    if (result.status === "applied") {
      results.push({ pending_action_id: action.id, status: "applied", receipt: result.receipt });
      continuation ??= continuationFromAction(claim.action);
    } else {
      results.push({
        pending_action_id: action.id,
        status: result.status,
        ...(result.receipt ? { receipt: result.receipt } : {}),
        error: { code: result.code, message: result.message, request_id: requestId },
      });
      stopped = true;
      authorizationDenied = result.authorizationDenied === true;
    }
  }

  if (authorizationDenied) return { results, continuation: null, authorizationDenied };

  // Ambiguous publication must stay open for reconciliation.
  if (!results.some((result) => result.status === "in_progress")) {
    const failed = results.some(({ status }) => status === "failed" || status === "not_claimable" || status === "skipped");
    await deps.setWorkflowTerminalStatus({ workflowId, status: failed ? "failed" : "completed" });
  }
  return { results, continuation, authorizationDenied };
}

export function batchStatusForResolvedAction(action: PendingActionRecord): BatchActionStatus {
  if (action.failure_code === "UPSTREAM_ACTION_FAILED") return "skipped";
  if (action.state === "applied") return "applied";
  if (action.state === "failed") return "failed";
  if (action.state === "discarded") return "discarded";
  return "already_resolved";
}

export function batchConfirmResponse(
  results: BatchActionResult[],
  history: Record<string, unknown>,
  continuation: PendingActionContinuation | null = null,
) {
  const applied = results.filter((result) => result.status === "applied").length;
  const failed = results.filter((result) => result.status === "failed" || result.status === "not_claimable" || result.status === "in_progress").length;
  const skipped = results.filter((result) => result.status === "skipped").length;
  return {
    status: failed > 0 || skipped > 0 ? "partial" : "ok",
    summary: {
      total: results.length,
      applied,
      failed,
      skipped,
    },
    results,
    continuation,
    ...history,
  };
}
