import { browserMutationError } from "../lib/mcp-browser.js";
import { chatDecisionAccess, publicReceipt } from "../services/approval-inbox.js";
import { config } from "../config.js";
import { getConversation } from "../db/conversations.js";
import { FastifyInstance } from "fastify";
import { resolveWorkspaceStorage } from "../services/workspace-storage.js";
import { PendingActionApplicationService, requireClaimId } from "../services/pending-action-application.js";
import {
  appendPendingActionUserReceipt,
  buildPendingActionResolutionHistory,
  PendingHistoryUnavailable,
  recordDecisionHistory,
  userReceiptText,
} from "../services/pending-action-history.js";
import {
  type BatchActionResult,
  batchConfirmResponse,
  confirmActiveBatch,
} from "../services/pending-action-batch.js";
import { requireAuth } from "../middleware/auth.js";
import { requireOwnerWorkspace } from "../db/workspaces.js";
import {
  claimPendingAction,
  discardPendingAction,
  pendingActionSource,
  matchesReviewedMembers,
  sameReviewedMembers,
  listPendingActionsForWorkflow,
  PendingActionRecord,
  releaseClaimBeforePublish,
  summarizePendingAction,
  resolveReviewedBatch,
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
  reviewed_members?: unknown;
}

const pendingActionApplication = new PendingActionApplicationService();

export default async function pendingActionRoutes(app: FastifyInstance, options: { wakeFollowups?: () => void } = {}) {
  app.addHook("preHandler", requireAuth);
  app.addHook("preHandler", rateLimit("pendingAction"));
  if (!config.demo) app.addHook("preHandler", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (request.headers.authorization || browserMutationError(request)) {
      return reply.code(403).send({ status: "error", error: { code: "BROWSER_ONLY",
        message: "Use the signed-in browser to review this change.", request_id: getOrCreateRequestId(request, reply) } });
    }
  });
  app.setErrorHandler((error, request, reply) => {
    if (!(error instanceof PendingHistoryUnavailable)) throw error;
    return reply.code(404).send({
      status: "error", error: { code: "NOT_FOUND", message: "Conversation not found",
        request_id: getOrCreateRequestId(request, reply) },
    });
  });
  if (config.standalone) app.addHook("preHandler", async (request, reply) => {
    // Core combines a standalone turn into one sealed change set.
    const { id } = request.params as { id?: string };
    const workspaceId = request.standaloneOwner?.workspace.id;
    const source = id && workspaceId ? await pendingActionSource(id, workspaceId) : null;
    const conversation = source && await getConversation(source.conversationId);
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
      const { actions, reviewable } = await visibleWorkflowActions(workflowId, workspace.id, userId);
      if (actions.length === 0) {
        reply.code(404);
        return { status: "error", error: { code: "NOT_FOUND", message: "Workflow not found", request_id: requestId } };
      }

      const members = request.body?.reviewed_members;
      if (!reviewable || actions.length < 2 || !matchesReviewedMembers(actions, members)) {
        // A crash after publication may leave only the durable result. An
        // exact retry can repair the timeline, never claim a remaining member.
        if (actions.length > 1 && sameReviewedMembers(actions, members)
          && actions.some(action => action.claimed_by_user_id === userId && ["applied", "failed"].includes(action.state))
          && actions.every(action => !action.claimed_by_user_id || action.claimed_by_user_id === userId)) {
          await recordDecisionHistory("confirm", actions);
        }
        return reply.code(409).send(resolutionConflict(requestId));
      }
      const conversationId = actions[0].conversation_id;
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

      const checked = await dispatchCheckPendingActionBatch({
        pending_actions: actions.map((action) => action.opaque_payload), ledger: storage.ledger,
      }, { logger: app.log, requestId, userId, conversationId }).catch(() => null);
      if (!checked?.ok || !checked.data || !["ok", "error"].includes(checked.data.status ?? "")) {
        reply.code(502);
        return { status: "error", error: { code: "BATCH_CHECK_UNAVAILABLE", message: "Could not verify this change set. No changes were attempted.", request_id: requestId } };
      }
      // Older Core releases checked only file and semantic conflicts. Any
      // member sealed to a particular HEAD also depends on the entire ledger.
      // One publish changes that HEAD even when all written files are disjoint.
      const revisionBound = actions.some(({ opaque_payload }) => {
        const spec = opaque_payload.execution_spec;
        return spec && typeof spec === "object" && ("base_head_sha" in spec || "runtime_binding" in spec);
      });
      if (checked.data.status === "error" || revisionBound) {
        if (checked.data.status === "error" && checked.data.publication_outcome !== "not_published") {
          reply.code(502);
          return { status: "error", error: { code: "BATCH_CHECK_UNAVAILABLE", message: "Could not verify this change set. No changes were attempted.", request_id: requestId } };
        }
        const code = checked.data.error?.code === "INTEGRITY_FAILED" ? "INTEGRITY_FAILED" : "BATCH_REPREPARE_REQUIRED";
        const failed = await resolveReviewedBatch({
          workflowId, workspaceId: workspace.id, members, userId, resolutionIdempotencyKey, state: "failed", failureCode: code,
          onDecision: (group, tx) => recordDecisionHistory("confirm", group, tx),
        });
        if (!failed) return reply.code(409).send(resolutionConflict(requestId));
        const results: BatchActionResult[] = [];
        for (const action of failed) {
          results.push({ pending_action_id: action.id, status: "failed",
            error: { code, message: "No changes were attempted. Prepare and review a new change set.", request_id: requestId } });
        }
        return {
          ...batchConfirmResponse(results, await buildPendingActionResolutionHistory(conversationId, requestId)),
          status: "failed", publication_outcome: "not_published",
        };
      }

      const batch = await confirmActiveBatch({
        workflowId, userId, workspaceId: workspace.id, requestId, resolutionIdempotencyKey, actions, members,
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

      if (!batch) return reply.code(409).send(resolutionConflict(requestId));
      const { authorizationDenied, results } = batch;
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
        action_count: actions.length,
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
      return batchConfirmResponse(results, history);
    },
  );

  for (const route of ["request-changes-all", "discard-all"] as const) {
    app.post<{ Params: { workflowId: string }; Body: ResolutionBody }>(
      `/workflows/:workflowId/${route}`,
      async (request, reply) => {
        const requestId = getOrCreateRequestId(request, reply);
        const userId = request.user!.id;
        const workspace = await requireOwnerWorkspace(userId);
        const { workflowId } = request.params;
        const { actions, reviewable } = await visibleWorkflowActions(workflowId, workspace.id, userId);
        if (!actions.length) return reply.code(404).send({
          status: "error", error: { code: "NOT_FOUND", message: "Workflow not found", request_id: requestId },
        });
        const members = request.body?.reviewed_members;
        const revise = route === "request-changes-all";
        const actionKind = revise ? "request_changes" : "cancel";
        const state = revise ? "superseded" : "discarded";
        if (!reviewable || actions.length < 2 || !matchesReviewedMembers(actions, members)) {
          if (actions.length > 1 && actions.every(action => action.state === state) && sameReviewedMembers(actions, members)) {
            await recordDecisionHistory(actionKind, actions);
          }
          return reply.code(409).send(resolutionConflict(requestId));
        }
        const resolved = await resolveReviewedBatch({
          workflowId, workspaceId: workspace.id, userId, members, state,
          resolutionIdempotencyKey: safeResolutionKey(request.body?.idempotency_key) ?? requestId,
          onDecision: (group, tx) => recordDecisionHistory(actionKind, group, tx),
        });
        if (!resolved) return reply.code(409).send(resolutionConflict(requestId));
        const conversationId = actions[0].conversation_id;
        const operation = revise ? "request_changes_all" : "discard_all";
        await recordPendingActionUsage(app, {
          requestId, userId, workspaceId: workspace.id, conversationId,
          eventType: `pending_action.${operation}.request`, status: "succeeded",
          metadata: { source: "pending_action", action: operation },
        });
        return batchConfirmResponse(resolved.map(action => ({
          pending_action_id: action.id, status: revise ? "already_resolved" : "discarded", receipt: publicReceipt(action),
        })), await buildPendingActionResolutionHistory(conversationId, requestId));
      },
    );
  }

  app.post<{ Params: { id: string }; Body: ResolutionBody }>(
    "/pending-actions/:id/confirm",
    async (request, reply) => {
      const requestId = getOrCreateRequestId(request, reply);
      const userId = request.user!.id;
      const workspace = await requireOwnerWorkspace(userId);
      const resolutionIdempotencyKey = safeResolutionKey(request.body?.idempotency_key) ?? requestId;
      const singleActionGuard = await requireSingleActionWorkflow(request.params.id, workspace.id, userId, requestId);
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
        if (claim.action.state === "failed" || claim.action.state === "applied") {
          await recordDecisionHistory(claim.action.claimed_by_user_id === userId ? "confirm" : null, [claim.action]);
        }
        if (claim.action.state !== "applied") return reply.code(409).send(resolutionConflict(requestId));
        const history = await buildPendingActionResolutionHistory(claim.action.conversation_id, requestId);
        return {
          status: "ok",
          pending_action: decisionSummary(claim.action),
          receipt: publicReceipt(claim.action),
          ...history,
        };
      }
      if (claim.status !== "claimed") {
        if (!(await getConversation(claim.action.conversation_id))) throw new PendingHistoryUnavailable();
        reply.code(409);
        return {
          status: "error",
          error: {
            code: claim.status === "in_progress" ? "PENDING_ACTION_IN_PROGRESS" : "PENDING_ACTION_NOT_CLAIMABLE",
            message: claim.status === "in_progress" ? "Pending action is already being applied" : "Pending action is not claimable",
            request_id: requestId,
          },
          pending_action: decisionSummary(claim.action),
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
        if (result.status === "in_progress" && !(await getConversation(claim.action.conversation_id))) {
          throw new PendingHistoryUnavailable();
        }
        reply.code(result.statusCode);
        return {
          status: "error",
          error: { code: result.code, message: result.message, request_id: requestId },
          ...(result.status === "in_progress" ? { pending_action: decisionSummary(claim.action) } : {}),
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
      if (history.agent_runs.some(run => run.triggering_action_id === resolved.id && run.status === "queued")) {
        options.wakeFollowups?.();
      }
      return {
        status: "ok",
        pending_action: decisionSummary(resolved),
        receipt: publicReceipt(resolved),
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
      const singleActionGuard = await requireSingleActionWorkflow(request.params.id, workspace.id, userId, requestId);
      if (!singleActionGuard.ok) {
        reply.code(singleActionGuard.statusCode);
        return singleActionGuard.body;
      }
      const result = await discardPendingAction({
        onDecision: (group, tx) => recordDecisionHistory("cancel", group, tx),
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
      if (result.status === "already_resolved") await recordDecisionHistory("cancel", [result.action]);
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
      return { status: "ok", pending_action: decisionSummary(result.action), ...history };
    },
  );

  app.post<{ Params: { id: string }; Body: ResolutionBody }>(
    "/pending-actions/:id/request-changes",
    async (request, reply) => {
      const requestId = getOrCreateRequestId(request, reply);
      const userId = request.user!.id;
      const workspace = await requireOwnerWorkspace(userId);
      const resolutionIdempotencyKey = safeResolutionKey(request.body?.idempotency_key) ?? requestId;
      const singleActionGuard = await requireSingleActionWorkflow(request.params.id, workspace.id, userId, requestId);
      if (!singleActionGuard.ok) {
        reply.code(singleActionGuard.statusCode);
        return singleActionGuard.body;
      }
      const result = await supersedePendingAction({
        onDecision: (group, tx) => recordDecisionHistory("request_changes", group, tx),
        actionId: request.params.id,
        workspaceId: workspace.id,
        userId,
        resolutionIdempotencyKey,
      });
      if (!result.action) {
        reply.code(404);
        return { status: "error", error: { code: "NOT_FOUND", message: "Pending action not found", request_id: requestId } };
      }
      if (result.status !== "superseded") {
        if (result.action.state === "superseded") await recordDecisionHistory("request_changes", [result.action]);
        return reply.code(409).send(resolutionConflict(requestId));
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
        pending_action: decisionSummary(result.action),
        next_run: {
          route: "POST /chat",
          conversation_id: result.action.conversation_id,
          supersedes_pending_action_id: result.action.id,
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

function decisionSummary(action: PendingActionRecord) {
  // A decision response is a receipt. A stale browser must not get the
  // original display through a retry, an in-flight conflict, or a revision.
  return { ...summarizePendingAction(action), display_summary: {} };
}

function safeResolutionKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const safe = value.replace(/[^A-Za-z0-9_.:-]+/g, "_").slice(0, 180);
  return safe || null;
}

// Check every resolution path, including duplicate confirmations, before
// returning a preview, claiming an action or appending any review receipts.
async function visibleWorkflowActions(workflowId: string, workspaceId: string, userId: string) {
  const actions = await listPendingActionsForWorkflow({ workflowId, workspaceId });
  const hidden = { actions: [], reviewable: false };
  if (!actions.length || actions.some(a => a.conversation_id !== actions[0].conversation_id)) return hidden;
  if (!config.demo) {
    const access = await chatDecisionAccess(userId, workspaceId, workflowId, actions);
    return access ? { actions, reviewable: access === "review" } : hidden;
  }
  const conversation = await getConversation(actions[0].conversation_id);
  return conversation?.workspace_id === workspaceId && conversation.user_id === userId
    ? { actions, reviewable: true } : hidden;
}

async function requireSingleActionWorkflow(actionId: string, workspaceId: string, userId: string, requestId: string): Promise<
  | { ok: true }
  | { ok: false; statusCode: number; body: Record<string, unknown> }
> {
  const source = await pendingActionSource(actionId, workspaceId);
  const { actions: workflowActions, reviewable } = source
    ? await visibleWorkflowActions(source.workflowId, workspaceId, userId) : { actions: [], reviewable: false };
  if (!workflowActions.some(item => item.id === actionId)) {
    return {
      ok: false,
      statusCode: 404,
      body: { status: "error", error: { code: "NOT_FOUND", message: "Pending action not found", request_id: requestId } },
    };
  }
  if (workflowActions.length === 1) {
    const current = workflowActions[0];
    if (current.state === "active" && !reviewable) {
      return { ok: false, statusCode: 409, body: resolutionConflict(requestId) };
    }
    return { ok: true };
  }
  return {
    ok: false,
    statusCode: 409,
    body: {
      status: "error",
      error: {
        code: "WORKFLOW_CHANGE_SET_REQUIRES_BATCH_RESOLUTION",
        message: "This workflow contains multiple pending actions. Resolve the change set as a batch.",
        request_id: requestId,
      },
      workflow_id: workflowActions[0].workflow_id,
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
