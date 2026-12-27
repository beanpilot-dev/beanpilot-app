import { config } from "../config.js";
import { getConversation } from "../db/conversations.js";
import { FastifyInstance } from "fastify";
import { resolveWorkspaceStorage } from "../services/workspace-storage.js";
import { PendingActionApplicationService, requireClaimId, continuationFromAction } from "../services/pending-action-application.js";
import {
  appendPendingActionBatchUserReceipts,
  appendPendingActionResolutionMessage,
  appendPendingActionUserReceipt,
  buildPendingActionResolutionHistory,
  terminalReceiptText,
  userReceiptText,
} from "../services/pending-action-history.js";
import {
  type BatchActionResult,
  batchConfirmResponse,
  batchStatusForResolvedAction,
  confirmActiveBatch,
} from "../services/pending-action-batch.js";
import { requireAuth } from "../middleware/auth.js";
import { requireOwnerWorkspace } from "../db/workspaces.js";
import {
  claimPendingAction,
  discardPendingAction,
  failActivePendingAction,
  getPendingAction,
  listActivePendingActionsForWorkflow,
  listPendingActionsForWorkflow,
  PendingActionRecord,
  releaseClaimBeforePublish,
  setWorkflowTerminalStatus,
  summarizePendingAction,
  supersedeActivePendingActionsForWorkflow,
  supersedePendingAction,
} from "../db/workflows.js";
import { recordRequestUsage } from "../db/usage-events.js";
import { dispatchCheckPendingActionBatch } from "../services/agent.js";
import {
  getOrCreateRequestId,
  logOperationalEvent,
  requestLogContext,
  safeError,
} from "../lib/logging.js";
import { rateLimit } from "../middleware/rate-limit.js";

interface ResolutionBody {
  idempotency_key?: string;
  instructions?: string;
}

const pendingActionApplication = new PendingActionApplicationService();

export default async function pendingActionRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);
  app.addHook("preHandler", rateLimit("pendingAction"));
  if (config.standalone) app.addHook("preHandler", async (request, reply) => {
    // Core combines a standalone turn into one sealed change set.
    const { id } = request.params as { id?: string };
    const action = id ? await getPendingAction(id) : null;
    const conversation = action && await getConversation(action.conversation_id);
    if (request.headers.authorization || !conversation || conversation.user_id !== request.user!.id
      || conversation.workspace_id !== request.standaloneOwner?.workspace.id) {
      return reply.code(404).send({ detail: "Not found" });
    }
    reply.header("Cache-Control", "no-store");
  });

  app.post<{ Params: { workflowId: string }; Body: ResolutionBody }>(
    "/workflows/:workflowId/confirm-all",
    async (request, reply) => {
      const requestId = getOrCreateRequestId(request, reply);
      const userId = request.user!.id;
      const workspace = await requireOwnerWorkspace(userId);
      const workflowId = request.params.workflowId;
      const resolutionIdempotencyKey = safeResolutionKey(request.body?.idempotency_key) ?? requestId;
      const allWorkflowActions = await listPendingActionsForWorkflow({ workflowId, workspaceId: workspace.id });
      if (allWorkflowActions.length === 0) {
        reply.code(404);
        return { status: "error", error: { code: "NOT_FOUND", message: "Workflow not found", request_id: requestId } };
      }

      const conversationId = allWorkflowActions[0].conversation_id;
      const activeActions = await listActivePendingActionsForWorkflow({ workflowId, workspaceId: workspace.id });
      if (activeActions.length === 0) {
        const results: BatchActionResult[] = [];
        const appliedActions = allWorkflowActions.filter((action) => action.state === "applied");
        await appendPendingActionBatchUserReceipts({
          actions: appliedActions,
          actionKind: "confirm",
          textForAction: (_action, index, total) => userReceiptText("confirm", index, total),
        });
        for (const action of allWorkflowActions) {
          results.push({
            pending_action_id: action.id,
            status: batchStatusForResolvedAction(action),
            receipt: action.result_receipt,
          });
          await appendPendingActionResolutionMessage({
            action,
            text: terminalReceiptText(action),
          });
        }
        const history = await buildPendingActionResolutionHistory(conversationId, requestId);
        return batchConfirmResponse(results, history);
      }

      const storage = await resolveWorkspaceStorage(workspace, {
        logger: app.log,
        requestId,
        userId,
        conversationId,
      });
      if (!storage) {
        reply.code(400);
        return { status: "error", error: { code: "SETUP_REQUIRED", message: "Workspace ledger setup is incomplete", request_id: requestId } };
      }

      // A running publication must be reconciled before any sibling is retried.
      if (activeActions.some((action) => action.state !== "active")) {
        const history = await buildPendingActionResolutionHistory(conversationId, requestId);
        return batchConfirmResponse(allWorkflowActions.map((action) => ({
          pending_action_id: action.id, status: batchStatusForResolvedAction(action), receipt: action.result_receipt,
        })), history);
      }
      if (activeActions.length > 1) {
        const checked = await dispatchCheckPendingActionBatch({
          pending_actions: activeActions.map((action) => action.opaque_payload), ledger: storage.ledger,
        }, { logger: app.log, requestId, userId, conversationId }).catch(() => null);
        if (!checked?.ok || !checked.data || !["ok", "error"].includes(checked.data.status ?? "")) {
          reply.code(502);
          return { status: "error", error: { code: "BATCH_CHECK_UNAVAILABLE", message: "Could not verify this change set. No changes were attempted.", request_id: requestId } };
        }
        if (checked.data.status === "error") {
          if (checked.data.publication_outcome !== "not_published") {
            reply.code(502);
            return { status: "error", error: { code: "BATCH_CHECK_UNAVAILABLE", message: "Could not verify this change set. No changes were attempted.", request_id: requestId } };
          }
          const results: BatchActionResult[] = [];
          const code = checked.data.error?.code === "INTEGRITY_FAILED" ? "INTEGRITY_FAILED" : "BATCH_REPREPARE_REQUIRED";
          for (const action of activeActions) {
            const failed = await failActivePendingAction({
              actionId: action.id, workspaceId: workspace.id, userId, resolutionIdempotencyKey,
              failureCode: code, receipt: { status: "not_published", failure_code: code }, updateWorkflowStatus: false,
            });
            if (failed) await appendPendingActionResolutionMessage({ action: failed, text: terminalReceiptText(failed) });
            results.push({ pending_action_id: action.id, status: failed ? "failed" : "in_progress",
              error: { code, message: "No changes were attempted. Prepare and review a new change set.", request_id: requestId } });
          }
          if (results.every((result) => result.status === "failed")) await setWorkflowTerminalStatus({ workflowId, status: "failed" });
          return batchConfirmResponse(results, await buildPendingActionResolutionHistory(conversationId, requestId));
        }
      }

      const { results, continuation, authorizationDenied } = await confirmActiveBatch({
        workflowId,
        userId,
        workspaceId: workspace.id,
        requestId,
        resolutionIdempotencyKey,
        actions: allWorkflowActions,
        activeActions,
        apply: (action) => pendingActionApplication.apply({
          logger: app.log,
          logContext: requestLogContext(request, requestId),
          requestId,
          userId,
          workspaceId: workspace.id,
          action,
          resolutionIdempotencyKey,
          storage,
          mode: "batch",
        }),
      });

      if (authorizationDenied && !results.some(({ status }) => status === "applied" || status === "in_progress")) {
        reply.code(400);
        return { status: "error", error: { code: "REPO_AUTH_FAILED", message: "Repository authorization failed", request_id: requestId } };
      }

      logOperationalEvent(app.log, results.some((result) => result.status === "failed") ? "warn" : "info", "pending_action.confirm_all.completed", {
        ...requestLogContext(request, requestId),
        user_id: userId,
        workspace_id: workspace.id,
        conversation_id: conversationId,
        workflow_id: workflowId,
        action_count: activeActions.length,
        applied_count: results.filter((result) => result.status === "applied" || result.status === "already_resolved").length,
        failed_count: results.filter((result) => result.status === "failed" || result.status === "not_claimable").length,
        skipped_count: results.filter((result) => result.status === "skipped").length,
      });
      await recordPendingActionUsage(app, {
        requestId,
        userId,
        workspaceId: workspace.id,
        conversationId,
        eventType: "pending_action.confirm_all.request",
        status: results.some((result) => result.status === "failed" || result.status === "not_claimable") ? "failed" : "succeeded",
        metadata: {
          source: "pending_action",
          action: "confirm_all",
        },
      });
      const history = await buildPendingActionResolutionHistory(conversationId, requestId);
      return batchConfirmResponse(results, history, continuation);
    },
  );

  app.post<{ Params: { workflowId: string }; Body: ResolutionBody }>(
    "/workflows/:workflowId/request-changes-all",
    async (request, reply) => {
      const requestId = getOrCreateRequestId(request, reply);
      const userId = request.user!.id;
      const workspace = await requireOwnerWorkspace(userId);
      const workflowId = request.params.workflowId;
      const resolutionIdempotencyKey = safeResolutionKey(request.body?.idempotency_key) ?? requestId;
      const actions = await listPendingActionsForWorkflow({ workflowId, workspaceId: workspace.id });
      if (actions.length === 0) {
        reply.code(404);
        return { status: "error", error: { code: "NOT_FOUND", message: "Workflow not found", request_id: requestId } };
      }
      const superseded = await supersedeActivePendingActionsForWorkflow({
        workflowId,
        workspaceId: workspace.id,
        userId,
        resolutionIdempotencyKey,
      });
      if (superseded === null) {
        reply.code(409);
        return { status: "error", error: {
          code: "PENDING_ACTION_IN_PROGRESS", message: "An action is already being applied", request_id: requestId,
        } };
      }
      const resultActions = superseded.length > 0 ? superseded : actions;
      await appendPendingActionBatchUserReceipts({
        actions: resultActions.filter((action) =>
          action.state === "superseded" || superseded.some((supersededAction) => supersededAction.id === action.id),
        ),
        actionKind: "request_changes",
        textForAction: (_action, index, total) => userReceiptText("request_changes", index, total),
      });
      for (const action of resultActions) {
        await appendPendingActionResolutionMessage({
          action,
          text: terminalReceiptText(action),
        });
      }
      const history = await buildPendingActionResolutionHistory(actions[0].conversation_id, requestId);
      await recordPendingActionUsage(app, {
        requestId,
        userId,
        workspaceId: workspace.id,
        conversationId: actions[0].conversation_id,
        eventType: "pending_action.request_changes_all.request",
        status: "succeeded",
        metadata: {
          source: "pending_action",
          action: "request_changes_all",
        },
      });
      return {
        status: "ok",
        results: resultActions.map((action) => ({
          pending_action_id: action.id,
          status: action.state === "superseded" ? "already_resolved" : "skipped",
          receipt: action.result_receipt,
        })),
        ...history,
      };
    },
  );

  app.post<{ Params: { workflowId: string }; Body: ResolutionBody }>(
    "/workflows/:workflowId/discard-all",
    async (request, reply) => {
      const requestId = getOrCreateRequestId(request, reply);
      const userId = request.user!.id;
      const workspace = await requireOwnerWorkspace(userId);
      const workflowId = request.params.workflowId;
      const resolutionIdempotencyKey = safeResolutionKey(request.body?.idempotency_key) ?? requestId;
      const actions = await listPendingActionsForWorkflow({ workflowId, workspaceId: workspace.id });
      if (actions.length === 0) {
        reply.code(404);
        return { status: "error", error: { code: "NOT_FOUND", message: "Workflow not found", request_id: requestId } };
      }
      const results: BatchActionResult[] = [];
      const discardedReceiptActions: PendingActionRecord[] = [];
      const resolutionReceiptActions: PendingActionRecord[] = [];
      for (const action of actions) {
        if (action.state !== "active") {
          results.push({
            pending_action_id: action.id,
            status: batchStatusForResolvedAction(action),
            receipt: action.result_receipt,
          });
          continue;
        }
        const result = await discardPendingAction({
          actionId: action.id,
          workspaceId: workspace.id,
          userId,
          resolutionIdempotencyKey,
        });
        if (result.action && (result.status === "discarded" || result.status === "already_resolved") && result.action.state === "discarded") {
          discardedReceiptActions.push(result.action);
          resolutionReceiptActions.push(result.action);
          results.push({ pending_action_id: result.action.id, status: "discarded", receipt: result.action.result_receipt });
        } else if (result.action && result.status === "already_resolved") {
          results.push({
            pending_action_id: result.action.id,
            status: batchStatusForResolvedAction(result.action),
            receipt: result.action.result_receipt,
          });
        } else {
          results.push({ pending_action_id: action.id, status: "failed" });
        }
      }
      await appendPendingActionBatchUserReceipts({
        actions: discardedReceiptActions,
        actionKind: "cancel",
        textForAction: (_action, index, total) => userReceiptText("cancel", index, total),
      });
      for (const action of resolutionReceiptActions) {
        await appendPendingActionResolutionMessage({
          action,
          text: terminalReceiptText(action),
        });
      }
      const history = await buildPendingActionResolutionHistory(actions[0].conversation_id, requestId);
      await recordPendingActionUsage(app, {
        requestId,
        userId,
        workspaceId: workspace.id,
        conversationId: actions[0].conversation_id,
        eventType: "pending_action.discard_all.request",
        status: results.some((result) => result.status === "failed") ? "failed" : "succeeded",
        metadata: {
          source: "pending_action",
          action: "discard_all",
        },
      });
      return batchConfirmResponse(results, history);
    },
  );

  app.post<{ Params: { id: string }; Body: ResolutionBody }>(
    "/pending-actions/:id/confirm",
    async (request, reply) => {
      const requestId = getOrCreateRequestId(request, reply);
      const userId = request.user!.id;
      const workspace = await requireOwnerWorkspace(userId);
      const resolutionIdempotencyKey = safeResolutionKey(request.body?.idempotency_key) ?? requestId;
      const singleActionGuard = await requireSingleActionWorkflow(request.params.id, workspace.id);
      if (!singleActionGuard.ok) {
        reply.code(singleActionGuard.statusCode);
        return singleActionGuard.body;
      }

      const claim = await claimPendingAction({
        actionId: request.params.id,
        workspaceId: workspace.id,
        userId,
        resolutionIdempotencyKey,
      });
      if (!claim.action) {
        reply.code(404);
        return { status: "error", error: { code: "NOT_FOUND", message: "Pending action not found", request_id: requestId } };
      }
      if (claim.status === "already_resolved") {
        if (claim.action.state === "applied") {
          await appendPendingActionUserReceipt({
            action: claim.action,
            actionKind: "confirm",
            text: userReceiptText("confirm", 0, 1),
          });
        }
        await appendPendingActionResolutionMessage({
          action: claim.action,
          text: terminalReceiptText(claim.action),
        });
        const history = await buildPendingActionResolutionHistory(claim.action.conversation_id, requestId);
        return {
          status: "ok",
          pending_action: summarizePendingAction(claim.action),
          receipt: claim.action.result_receipt,
          ...history,
        };
      }
      if (claim.status !== "claimed") {
        reply.code(409);
        return {
          status: "error",
          error: {
            code: claim.status === "in_progress" ? "PENDING_ACTION_IN_PROGRESS" : "PENDING_ACTION_NOT_CLAIMABLE",
            message: claim.status === "in_progress" ? "Pending action is already being applied" : "Pending action is not claimable",
            request_id: requestId,
          },
          pending_action: summarizePendingAction(claim.action),
        };
      }
      await appendPendingActionUserReceipt({
        action: claim.action,
        actionKind: "confirm",
        text: userReceiptText("confirm", 0, 1),
      });

      const storage = await resolveWorkspaceStorage(workspace, {
        logger: app.log,
        requestId,
        userId,
        conversationId: claim.action.conversation_id,
      });
      if (!storage) {
        await releaseClaimBeforePublish({
          actionId: claim.action.id,
          workspaceId: workspace.id,
          claimId: requireClaimId(claim.action),
          reason: "SETUP_REQUIRED",
        });
        reply.code(400);
        return { status: "error", error: { code: "SETUP_REQUIRED", message: "Workspace ledger setup is incomplete", request_id: requestId } };
      }

      const result = await pendingActionApplication.apply({
        logger: app.log,
        logContext: requestLogContext(request, requestId),
        requestId,
        userId,
        workspaceId: workspace.id,
        action: claim.action,
        resolutionIdempotencyKey,
        storage,
        mode: "single",
      });
      if (result.status !== "applied") {
        reply.code(result.statusCode);
        return {
          status: "error",
          error: { code: result.code, message: result.message, request_id: requestId },
          ...(result.status === "in_progress" ? { pending_action: summarizePendingAction(claim.action) } : {}),
        };
      }
      const resolved = result.action;
      logOperationalEvent(app.log, "info", "pending_action.confirm.completed", {
        ...requestLogContext(request, requestId),
        user_id: userId,
        workspace_id: workspace.id,
        conversation_id: claim.action.conversation_id,
        workflow_id: claim.action.workflow_id,
        pending_action_id: claim.action.id,
      });
      await recordPendingActionUsage(app, {
        requestId,
        userId,
        workspaceId: workspace.id,
        conversationId: claim.action.conversation_id,
        agentRunId: claim.action.creating_run_id,
        eventType: "pending_action.confirm.request",
        status: "succeeded",
        metadata: {
          source: "pending_action",
          action: "confirm",
        },
      });
      const history = await buildPendingActionResolutionHistory(claim.action.conversation_id, requestId);
      return {
        status: "ok",
        pending_action: resolved ? summarizePendingAction(resolved) : summarizePendingAction(claim.action),
        receipt: result.receipt,
        continuation: resolved ? continuationFromAction(claim.action) : null,
        ...history,
      };
    },
  );

  app.post<{ Params: { id: string }; Body: ResolutionBody }>(
    "/pending-actions/:id/discard",
    async (request, reply) => {
      const requestId = getOrCreateRequestId(request, reply);
      const userId = request.user!.id;
      const workspace = await requireOwnerWorkspace(userId);
      const resolutionIdempotencyKey = safeResolutionKey(request.body?.idempotency_key) ?? requestId;
      const singleActionGuard = await requireSingleActionWorkflow(request.params.id, workspace.id);
      if (!singleActionGuard.ok) {
        reply.code(singleActionGuard.statusCode);
        return singleActionGuard.body;
      }
      const result = await discardPendingAction({
        actionId: request.params.id,
        workspaceId: workspace.id,
        userId,
        resolutionIdempotencyKey,
      });
      if (!result.action) {
        reply.code(404);
        return { status: "error", error: { code: "NOT_FOUND", message: "Pending action not found", request_id: requestId } };
      }
      if (result.action.state !== "discarded") return reply.code(409).send(resolutionConflict(requestId));
      if (result.status === "discarded" || result.status === "already_resolved") {
        await appendPendingActionUserReceipt({
          action: result.action,
          actionKind: "cancel",
          text: userReceiptText("cancel", 0, 1),
        });
        await appendPendingActionResolutionMessage({
          action: result.action,
          text: terminalReceiptText(result.action),
        });
      }
      logOperationalEvent(app.log, "info", "pending_action.discard.completed", {
        ...requestLogContext(request, requestId),
        user_id: userId,
        workspace_id: workspace.id,
        conversation_id: result.action.conversation_id,
        workflow_id: result.action.workflow_id,
        pending_action_id: result.action.id,
        result_status: result.status,
      });
      await recordPendingActionUsage(app, {
        requestId,
        userId,
        workspaceId: workspace.id,
        conversationId: result.action.conversation_id,
        agentRunId: result.action.creating_run_id,
        eventType: "pending_action.discard.request",
        status: result.status === "discarded" || result.status === "already_resolved" ? "succeeded" : "failed",
        metadata: {
          source: "pending_action",
          action: "discard",
        },
      });
      const history = await buildPendingActionResolutionHistory(result.action.conversation_id, requestId);
      return { status: "ok", pending_action: summarizePendingAction(result.action), ...history };
    },
  );

  app.post<{ Params: { id: string }; Body: ResolutionBody }>(
    "/pending-actions/:id/request-changes",
    async (request, reply) => {
      const requestId = getOrCreateRequestId(request, reply);
      const userId = request.user!.id;
      const workspace = await requireOwnerWorkspace(userId);
      const resolutionIdempotencyKey = safeResolutionKey(request.body?.idempotency_key) ?? requestId;
      const singleActionGuard = await requireSingleActionWorkflow(request.params.id, workspace.id);
      if (!singleActionGuard.ok) {
        reply.code(singleActionGuard.statusCode);
        return singleActionGuard.body;
      }
      const existing = await getPendingAction(request.params.id);
      const result = await supersedePendingAction({
        actionId: request.params.id,
        workspaceId: workspace.id,
        userId,
        resolutionIdempotencyKey,
      });
      if (!result.action) {
        reply.code(404);
        return { status: "error", error: { code: "NOT_FOUND", message: "Pending action not found", request_id: requestId } };
      }
      if (result.action.state !== "superseded") return reply.code(409).send(resolutionConflict(requestId));
      if (result.status === "superseded" || result.status === "already_resolved") {
        await appendPendingActionUserReceipt({
          action: result.action,
          actionKind: "request_changes",
          text: userReceiptText("request_changes", 0, 1),
        });
      }
      if (result.status === "superseded" || result.status === "already_resolved") {
        await appendPendingActionResolutionMessage({
          action: result.action,
          text: terminalReceiptText(result.action),
        });
      }
      logOperationalEvent(app.log, "info", "pending_action.request_changes.superseded", {
        ...requestLogContext(request, requestId),
        user_id: userId,
        workspace_id: workspace.id,
        conversation_id: result.action.conversation_id,
        workflow_id: result.action.workflow_id,
        pending_action_id: result.action.id,
        result_status: result.status,
        had_instructions: Boolean(request.body?.instructions?.trim()),
      });
      const history = await buildPendingActionResolutionHistory(result.action.conversation_id, requestId);
      return {
        status: "ok",
        pending_action: summarizePendingAction(result.action),
        next_run: {
          route: "POST /chat",
          conversation_id: result.action.conversation_id,
          supersedes_pending_action_id: existing?.id ?? result.action.id,
          required_body: {
            context_id: result.action.conversation_id,
            message: "User revision instructions",
            client_request_id: "new idempotency key",
          },
        },
        ...history,
      };
    },
  );
}

function resolutionConflict(requestId: string) {
  return { status: "error", error: { code: "PENDING_ACTION_CONFLICT",
    message: "The review changed in another request. Refresh before continuing.", request_id: requestId } };
}

function safeResolutionKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const safe = value.replace(/[^A-Za-z0-9_.:-]+/g, "_").slice(0, 180);
  return safe || null;
}

async function requireSingleActionWorkflow(actionId: string, workspaceId: string): Promise<
  | { ok: true }
  | { ok: false; statusCode: number; body: Record<string, unknown> }
> {
  const action = await getPendingAction(actionId);
  if (!action || action.workspace_id !== workspaceId) {
    return {
      ok: false,
      statusCode: 404,
      body: { status: "error", error: { code: "NOT_FOUND", message: "Pending action not found" } },
    };
  }
  const workflowActions = await listPendingActionsForWorkflow({
    workflowId: action.workflow_id,
    workspaceId,
  });
  if (workflowActions.length <= 1) return { ok: true };
  return {
    ok: false,
    statusCode: 409,
    body: {
      status: "error",
      error: {
        code: "WORKFLOW_CHANGE_SET_REQUIRES_BATCH_RESOLUTION",
        message: "This workflow contains multiple pending actions. Resolve the change set as a batch.",
      },
      workflow_id: action.workflow_id,
      pending_actions: workflowActions.map(summarizePendingAction),
    },
  };
}

async function recordPendingActionUsage(app: FastifyInstance, input: {
  requestId: string;
  userId: string;
  workspaceId: string;
  conversationId: string;
  agentRunId?: string | null;
  eventType: string;
  status: string;
  metadata: Record<string, unknown>;
}): Promise<void> {
  try {
    await recordRequestUsage({
      userId: input.userId,
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      agentRunId: input.agentRunId ?? null,
      requestId: input.requestId,
      eventType: input.eventType,
      status: input.status,
      metadata: input.metadata,
    });
  } catch (error) {
    logOperationalEvent(app.log, "warn", "usage.pending_action.persist_failed", {
      request_id: input.requestId,
      user_id: input.userId,
      workspace_id: input.workspaceId,
      conversation_id: input.conversationId,
      ...safeError(error),
    });
  }
}
