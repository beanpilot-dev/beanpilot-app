import {
  claimPendingAction,
  failActivePendingAction,
  setWorkflowTerminalStatus,
  type PendingActionRecord,
} from "../db/workflows.js";
import {
  type PendingActionApplicationResult,
} from "./pending-action-application.js";
import { publicReceipt } from "./approval-inbox.js";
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
  members: unknown;
  apply(action: PendingActionRecord): Promise<PendingActionApplicationResult>;
}

const defaultDependencies = {
  claimPendingAction,
  failActivePendingAction,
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
  const first = input.actions[0];
  const initial = await deps.claimPendingAction({
    ...claimScope, actionId: first.id, batch: { workflowId, members: input.members },
  });
  // A concurrent decision may have won during the preflight. A losing request
  // must not even mark a later sibling as skipped, or append an approval.
  if (initial.status !== "claimed" || !initial.action) return null;
  const results: BatchActionResult[] = [];
  let stopped = false;
  let authorizationDenied = false;
  await deps.appendPendingActionBatchUserReceipts({
    actions: input.actions,
    actionKind: "confirm",
    textForAction: (_action, index, total) => userReceiptText("confirm", index, total),
  });

  for (const action of input.actions) {
    if (authorizationDenied) {
      // No request was dispatched. A fresh review can retry an entirely
      // untouched group. A partial publication will fail full membership.
      results.push({ pending_action_id: action.id, status: "skipped" });
      continue;
    }
    if (stopped) {
      const skipped = await deps.failActivePendingAction({
        ...claimScope, actionId: action.id, failureCode: "UPSTREAM_ACTION_FAILED", updateWorkflowStatus: false,
      });
      if (skipped) {
        await deps.appendPendingActionResolutionMessage({ action: skipped, text: terminalReceiptText(skipped) });
      }
      results.push({ pending_action_id: action.id, status: "skipped" });
      continue;
    }

    const claim = action === first ? initial : await deps.claimPendingAction({ ...claimScope, actionId: action.id });
    if (claim.status !== "claimed" || !claim.action) {
      results.push({ pending_action_id: action.id, status: claim.status === "in_progress" ? "in_progress" : "not_claimable" });
      stopped = true;
      continue;
    }

    const result = await input.apply(claim.action);
    if (result.status === "applied") {
      results.push({ pending_action_id: action.id, status: "applied", receipt: publicReceipt(result.action) });
    } else {
      results.push({
        pending_action_id: action.id,
        status: result.status,
        ...(result.receipt?.status === "not_published" ? { receipt: { status: "not_published" } } : {}),
        error: { code: result.code, message: result.message, request_id: requestId },
      });
      stopped = true;
      authorizationDenied = result.authorizationDenied === true;
    }
  }

  if (authorizationDenied) return { results, authorizationDenied };

  // Ambiguous publication must stay open for reconciliation.
  if (!results.some((result) => result.status === "in_progress")) {
    const failed = results.some(({ status }) => status === "failed" || status === "not_claimable" || status === "skipped");
    await deps.setWorkflowTerminalStatus({ workflowId, status: failed ? "failed" : "completed" });
  }
  return { results, authorizationDenied };
}

export function batchConfirmResponse(
  results: BatchActionResult[],
  history: Record<string, unknown>,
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
    ...history,
  };
}
