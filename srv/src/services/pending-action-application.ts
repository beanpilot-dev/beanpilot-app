import { beginChatPublication } from "../db/standalone.js";
import { chatPreview } from "./standalone-publication.js";
import { publishSealedAction, publicationFailure, publicationResult } from "./ledger-publication.js";
import { dropReview } from "../lib/standalone-chat-reviews.js";
import type { ApplyPendingActionResponse } from "./agent.js";
import type { FastifyBaseLogger } from "fastify";
import {
  markClaimReconciliationRequired,
  markHostedDispatch,
  failClaimedPendingAction,
  releaseClaimBeforePublish,
  resolvePendingActionApplied,
  type PendingActionRecord,
} from "../db/workflows.js";
import { recordWorkspaceActivity } from "../db/workspace-activity.js";
import { logOperationalEvent, safeError } from "../lib/logging.js";
import { dispatchApplyPendingAction } from "./agent.js";
import type { WorkspaceStorage } from "./workspace-storage.js";
import { appendPendingActionResolutionMessage, terminalReceiptText } from "./pending-action-history.js";

export interface PendingActionApplicationDependencies {
  markHostedDispatch: typeof markHostedDispatch;
  dispatchApplyPendingAction: typeof dispatchApplyPendingAction;
  releaseClaimBeforePublish: typeof releaseClaimBeforePublish;
  markClaimReconciliationRequired: typeof markClaimReconciliationRequired;
  failClaimedPendingAction: typeof failClaimedPendingAction;
  resolvePendingActionApplied: typeof resolvePendingActionApplied;
  appendPendingActionResolutionMessage: typeof appendPendingActionResolutionMessage;
  recordWorkspaceActivity: typeof recordWorkspaceActivity;
}

export const defaultPendingActionApplicationDependencies: PendingActionApplicationDependencies = {
  markHostedDispatch,
  dispatchApplyPendingAction,
  releaseClaimBeforePublish,
  markClaimReconciliationRequired,
  failClaimedPendingAction,
  resolvePendingActionApplied,
  appendPendingActionResolutionMessage,
  recordWorkspaceActivity,
};

export interface PendingActionApplicationInput {
  logger: FastifyBaseLogger;
  logContext: Record<string, unknown>;
  requestId: string;
  userId: string;
  workspaceId: string;
  action: PendingActionRecord;
  resolutionIdempotencyKey: string;
  storage: WorkspaceStorage;
  mode: "single" | "batch";
}

export type PendingActionApplicationResult =
  | { status: "applied"; action: PendingActionRecord; receipt: Record<string, unknown> | null }
  | {
    status: "failed" | "in_progress";
    statusCode: number;
    code: string;
    message: string;
    receipt?: Record<string, unknown>;
    authorizationDenied?: true;
  };

/** Apply one claimed action with current repository authorization. */
export class PendingActionApplicationService {
  constructor(
    private readonly dependencies: PendingActionApplicationDependencies = defaultPendingActionApplicationDependencies,
  ) {}

  async apply(input: PendingActionApplicationInput): Promise<PendingActionApplicationResult> {
    const deps = this.dependencies;
    const integrityDigest = input.action.integrity_digest ?? embeddedIntegrityDigest(input.action.opaque_payload);
    if (!integrityDigest) {
      const released = await deps.releaseClaimBeforePublish({
        actionId: input.action.id,
        workspaceId: input.workspaceId,
        claimId: requireClaimId(input.action),
        reason: "INTEGRITY_FAILED",
      });
      // Batch confirmation previously materialized this resolution immediately.
      if (input.mode === "batch" && released) {
        await deps.appendPendingActionResolutionMessage({ action: released, text: terminalReceiptText(released) });
      }
      return { status: "failed", statusCode: 409, code: "INTEGRITY_FAILED", message: "Pending action apply failed" };
    }

    // Each claim is a separate publish. A previous item may have taken long
    // enough for the visitor to sign out or the owner to disconnect GitHub.
    const repo = await input.storage.acquireRepository(input.action.opaque_payload).catch(() => {
      logOperationalEvent(input.logger, "warn", "pending_action.repository_unavailable", {
        request_id: input.requestId,
        workspace_id: input.workspaceId,
        pending_action_id: input.action.id,
      });
      return null;
    });
    if (!repo) {
      const released = await deps.releaseClaimBeforePublish({
        actionId: input.action.id,
        workspaceId: input.workspaceId,
        claimId: requireClaimId(input.action),
        reason: "REPO_AUTH_FAILED",
      });
      if (!released) return {
        authorizationDenied: true,
        status: "in_progress", statusCode: 409, code: "PENDING_ACTION_RECONCILIATION_REQUIRED",
        message: "Pending action resolution requires reconciliation",
      };
      return {
        status: "failed", statusCode: 400, code: "REPO_AUTH_FAILED", authorizationDenied: true,
        message: "Repository authorization failed",
      };
    }

    if (input.storage.kind === "github") {
      const claim = {
        workspaceId: input.workspaceId, actionId: input.action.id, claimId: requireClaimId(input.action),
      };
      if (!await deps.markHostedDispatch(claim)) {
        const released = await deps.releaseClaimBeforePublish({ ...claim, reason: "PREVIEW_REQUIRED" });
        return released
          ? { status: "failed", statusCode: 409, code: "PREVIEW_REQUIRED", message: "Refresh this review before proceeding." }
          : { status: "in_progress", statusCode: 409, code: "PENDING_ACTION_IN_PROGRESS",
              message: "The decision has changed. Check its current status." };
      }
    }

    const eventPrefix = input.mode === "single" ? "pending_action.confirm" : "pending_action.confirm_all";
    logOperationalEvent(input.logger, "info", `${eventPrefix}.dispatch_start`, {
      ...input.logContext,
      user_id: input.userId,
      workspace_id: input.workspaceId,
      conversation_id: input.action.conversation_id,
      workflow_id: input.action.workflow_id,
      pending_action_id: input.action.id,
      action_type: input.action.action_type,
    });

    const dispatch = input.storage.kind === "standalone" ? applyBoundReview(input) : deps.dispatchApplyPendingAction({
      repo,
      user_id: input.userId,
      request_id: input.requestId,
      workflow_id: input.action.workflow_id,
      pending_action_id: embeddedPendingActionId(input.action.opaque_payload) ?? input.action.id,
      payload_digest: input.action.payload_digest,
      integrity_digest: integrityDigest,
      opaque_payload: input.action.opaque_payload,
      approval_proof: buildApprovalProof(input.action, input.userId, input.requestId),
      ledger: input.storage.ledger,
    }, {
      logger: input.logger,
      requestId: input.requestId,
      userId: input.userId,
      conversationId: input.action.conversation_id,
    });
    const result = await dispatch.catch(async (error) => {
      await deps.markClaimReconciliationRequired({
        actionId: input.action.id,
        workspaceId: input.workspaceId,
        claimId: requireClaimId(input.action),
        reason: "AGENT_DISPATCH_AMBIGUOUS",
      });
      logOperationalEvent(input.logger, "error", `${eventPrefix}.dispatch_failed`, {
        ...input.logContext,
        user_id: input.userId,
        workspace_id: input.workspaceId,
        conversation_id: input.action.conversation_id,
        workflow_id: input.action.workflow_id,
        pending_action_id: input.action.id,
        ...safeError(error),
      });
      return null;
    });

    if (!result) {
      return { status: "in_progress", statusCode: 502, code: "AGENT_APPLY_FAILED", message: "Publication outcome is unconfirmed. Do not submit the same change again." };
    }
    const reviewed = input.storage.kind !== "standalone" && input.action.action_type === "change_set";
    const verified = reviewed ? verifyChatReceipt(input.action, result) : null;
    if (!result.ok || result.data?.status === "error" || (reviewed && !verified)) {
      const code = safeAgentApplyCode(result.data?.error?.code) ?? "AGENT_APPLY_FAILED";
      if (result.data?.publication_outcome === "not_published"
        && (!reviewed || (result.status < 500 && !result.data.receipt && !!result.data.error?.code))) {
        const receipt = { status: "not_published", failure_code: code };
        const failed = await deps.failClaimedPendingAction({
          actionId: input.action.id,
          workspaceId: input.workspaceId,
          claimId: requireClaimId(input.action),
          resolutionIdempotencyKey: input.resolutionIdempotencyKey,
          failureCode: code,
          receipt,
          ...(input.mode === "batch" ? { updateWorkflowStatus: false } : {}),
        });
        if (!failed) return {
          status: "in_progress", statusCode: 409, code: "PENDING_ACTION_RECONCILIATION_REQUIRED",
          message: "Pending action resolution requires reconciliation",
        };
        await deps.appendPendingActionResolutionMessage({ action: failed, text: terminalReceiptText(failed) });
        return {
          status: "failed", statusCode: 409, code, receipt,
          message: "No change was published. Prepare and review a new action.",
        };
      }
      await deps.markClaimReconciliationRequired({
        actionId: input.action.id,
        workspaceId: input.workspaceId,
        claimId: requireClaimId(input.action),
        reason: `AGENT_RESPONSE_${code}`,
      });
      return {
        status: "in_progress",
        statusCode: result.status >= 400 ? result.status : 502,
        code,
        message: "Publication outcome is unconfirmed. Do not submit the same change again.",
        receipt: { status_code: result.status },
      };
    }

    const resolved = await deps.resolvePendingActionApplied({
      actionId: input.action.id,
      workspaceId: input.workspaceId,
      resolutionIdempotencyKey: input.resolutionIdempotencyKey,
      claimId: requireClaimId(input.action),
      receipt: verified ?? buildApplyReceipt(input.action, result.data),
      ...(input.mode === "single" && input.action.action_type === "change_set"
        && (verified || input.storage.kind === "standalone") ? { verifiedPublication: true } : {}),
      ...(input.mode === "batch" ? { updateWorkflowStatus: false } : {}),
    });
    if (resolved) {
      await deps.appendPendingActionResolutionMessage({ action: resolved, text: terminalReceiptText(resolved) });
      await this.recordPublishedActivity(input, resolved);
    }
    if (!resolved) {
      return {
        status: "in_progress",
        statusCode: 409,
        code: "PENDING_ACTION_RECONCILIATION_REQUIRED",
        message: "Pending action publication requires reconciliation",
      };
    }
    return { status: "applied", action: resolved, receipt: resolved.result_receipt ?? result.data?.receipt ?? null };
  }

  private async recordPublishedActivity(input: PendingActionApplicationInput, action: PendingActionRecord): Promise<void> {
    const receipt = action.result_receipt;
    const rawRevision = typeof receipt?.commit_sha === "string"
      ? receipt.commit_sha
      : typeof receipt?.revision === "string" ? receipt.revision : null;
    if (input.storage.kind === "standalone") return;
    if (receipt?.status !== "published") return;
    try {
      await this.dependencies.recordWorkspaceActivity({
        eventKey: `publication.chat:${action.id}`,
        userId: input.userId,
        workspaceId: input.workspaceId,
        type: "publication",
        outcome: "published",
        requestId: input.requestId,
        referenceId: action.id,
        revision: rawRevision && /^[a-f0-9]{40}$/i.test(rawRevision) ? rawRevision : null,
      });
    } catch {
      logOperationalEvent(input.logger, "warn", "workspace.activity.record_failed", {
        ...input.logContext,
        user_id: input.userId,
        workspace_id: input.workspaceId,
        activity_type: "publication",
      });
    }
  }
}

/** A claimed action always carries an opaque CAS token.  Do not allow terminal
 * transitions to degrade into action-id-only updates if persisted data is bad. */
export function requireClaimId(action: PendingActionRecord): string {
  if (!action.claim_id) throw new Error("Applying pending action is missing its claim token");
  return action.claim_id;
}

function verifyChatReceipt(action: PendingActionRecord, response: {
  ok: boolean; status: number; data?: ApplyPendingActionResponse;
}): Record<string, unknown> | null {
  const operation = embeddedPendingActionId(action.opaque_payload);
  const spec = action.opaque_payload.execution_spec;
  if (!operation || !spec || typeof spec !== "object" || !("runtime_binding" in spec)) return null;
  const target = spec.runtime_binding;
  if (!target || typeof target !== "object" || !("branch" in target) || typeof target.branch !== "string"
    || !("base_head_sha" in target) || typeof target.base_head_sha !== "string"
    || response.data?.publication_outcome !== undefined) return null;
  const result = publicationResult(response, response.data, operation, target.branch, target.base_head_sha);
  return result.outcome === "succeeded" ? result.receipt : null;
}

function buildApplyReceipt(
  action: PendingActionRecord,
  data: { receipt?: Record<string, unknown>; result?: Record<string, unknown> } | undefined,
): Record<string, unknown> {
  const nestedResult = data?.result;
  const rawReceipt = data?.receipt
    ?? (nestedResult?.receipt && typeof nestedResult.receipt === "object"
      ? nestedResult.receipt as Record<string, unknown>
      : null)
    ?? { status: "ok" };
  if (action.action_type !== "delete_transaction") return rawReceipt;

  const display = action.display_summary;
  const existingAudit = rawReceipt.audit && typeof rawReceipt.audit === "object"
    ? rawReceipt.audit as Record<string, unknown>
    : {};
  const audit: Record<string, unknown> = {
    ...existingAudit,
    pending_action_id: existingAudit.pending_action_id ?? action.id,
    action_type: action.action_type,
    deletion_classification: "high_risk_transaction_deletion",
    result: "committed",
  };
  for (const key of ["transaction_ref", "revision_fingerprint"] as const) {
    const value = display[key];
    if (typeof value === "string" && value.trim()) audit[key] = value;
  }
  const commitSha = firstString(
    rawReceipt.commit_sha,
    rawReceipt.result && typeof rawReceipt.result === "object"
      ? (rawReceipt.result as Record<string, unknown>).commit_sha
      : null,
  );
  if (commitSha) audit.commit_sha = commitSha;
  return { ...rawReceipt, audit };
}

function buildApprovalProof(
  action: PendingActionRecord,
  approvedBy: string,
  approvalId: string,
): Record<string, unknown> {
  return {
    approved_by: approvedBy,
    approved_at: new Date().toISOString(),
    approval_id: approvalId,
    pending_action_id: embeddedPendingActionId(action.opaque_payload) ?? action.id,
    payload_digest: action.payload_digest,
    integrity_digest: action.integrity_digest ?? embeddedIntegrityDigest(action.opaque_payload),
    host: "beanpilot-srv",
  };
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function safeAgentApplyCode(value: unknown): string | null {
  return typeof value === "string" && /^[A-Z0-9_]{2,80}$/.test(value) ? value : null;
}

function embeddedPendingActionId(payload: Record<string, unknown>): string | null {
  const value = payload.pending_action_id;
  return typeof value === "string" && value ? value : null;
}

function embeddedIntegrityDigest(payload: Record<string, unknown>): string | null {
  const value = payload.digest;
  return typeof value === "string" && value ? value : null;
}

async function applyBoundReview(input: PendingActionApplicationInput): Promise<{
  ok: boolean; data: ApplyPendingActionResponse; status: number;
}> {
  if (input.storage.kind !== "standalone") throw new Error("Invalid storage");
  const { binding } = input.storage;
  const { action } = input;
  const rejected = (code: string) => ({
    ok: false, status: 409,
    data: { status: "error", publication_outcome: "not_published" as const, error: { code } },
  });
  const preview = chatPreview(action.opaque_payload, binding, input.userId, input.storage.ledger.management_id);
  if (action.payload_digest !== preview.digest || action.base_head_sha !== preview.base
    || Date.parse(action.expires_at) <= Date.now()) return rejected("PREVIEW_REQUIRED");
  if (!await beginChatPublication({ workspaceId: input.workspaceId, userId: input.userId,
    actionId: action.id, claimId: requireClaimId(action), binding })) return rejected("PREVIEW_REQUIRED");
  const result = await publishSealedAction(binding, action.id, input.requestId, {
    owner_user_id: input.userId, branch: binding.branch, base_head_sha: preview.base,
    payload_digest: preview.digest, canonical_action: action.opaque_payload,
  });
  dropReview(action.id);
  if (result.outcome === "unknown") throw new Error("Unconfirmed publication");
  if (result.outcome === "failed") return rejected(publicationFailure(result.code) ?? "PREVIEW_REQUIRED");
  return { ok: true, status: 200, data: { status: "ok", receipt: {
    status: "published", commit_sha: result.receipt.commit_sha, operation_id: action.id,
  } } };
}
