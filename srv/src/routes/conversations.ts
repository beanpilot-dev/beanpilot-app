import { config } from "../config.js";
import { createHash } from "node:crypto";
import { FastifyInstance } from "fastify";
import { v4 as uuid } from "uuid";
import {
  createConversation,
  getConversation,
  listConversations,
  touchConversation,
} from "../db/conversations.js";
import { readConversationTimeline } from "../services/conversation-history.js";
import {
  AgentRunActivityRecord,
  AgentRunRecord,
  listRecentRuns,
  listRunActivitiesForRuns,
} from "../db/agent-runs.js";
import { listActivePendingActions } from "../db/workflows.js";
import { recordRequestUsage } from "../db/usage-events.js";
import { dispatchStats, StatsRequest } from "../services/agent.js";
import { resolveWorkspaceStorage } from "../services/workspace-storage.js";
import { requireAuth } from "../middleware/auth.js";
import { requireOwnerWorkspace } from "../db/workspaces.js";
import {
  getOrCreateRequestId,
  logOperationalEvent,
  requestLogContext,
  safeError,
} from "../lib/logging.js";

interface CreateBody {
  name: string;
  tag?: string | null;
  account_whitelist?: string[] | null;
}

declare module "fastify" {
  interface FastifyRequest {
    user?: {
      id: string; email: string; name: string;
      emailVerified: boolean; createdAt: Date; updatedAt: Date;
    };
  }
}

export default async function conversationRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);
  if (config.standalone) app.addHook("preHandler", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (request.method !== "GET" || request.routeOptions.url?.endsWith("/stats") || request.headers.authorization) {
      return reply.code(404).send({ detail: "Not found" });
    }
  });

  // POST /conversations — create a new conversation
  app.post<{ Body: CreateBody }>("/conversations", async (request, reply) => {
    const userId = request.user!.id;
    const { name, tag, account_whitelist } = request.body;
    const conv = await createConversation(
      userId, name, tag ?? null, account_whitelist ?? null,
    );
    reply.code(201);
    return conv;
  });

  // GET /conversations — list user's conversations
  app.get("/conversations", async (request) => {
    const userId = request.user!.id;
    const conversations = await listConversations(userId);
    const pendingCounts = await Promise.all(
      conversations.map(async (conversation) => ({
        conversationId: conversation.id,
        count: (await listActivePendingActions(conversation.id)).length,
      })),
    );
    const countByConversationId = new Map(pendingCounts.map((item) => [item.conversationId, item.count]));
    return conversations.map((conversation) => ({
      ...conversation,
      pending_action_count: countByConversationId.get(conversation.id) ?? 0,
    }));
  });

  // GET /conversations/:id — get a single conversation
  app.get<{ Params: { id: string } }>(
    "/conversations/:id",
    async (request, reply) => {
      const requestId = getOrCreateRequestId(request, reply);
      const userId = request.user!.id;
      const conv = await getConversation(request.params.id);
      if (!conv || conv.user_id !== userId) {
        logOperationalEvent(app.log, "warn", "conversation.read.not_found", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          conversation_id: request.params.id,
        });
        reply.code(404);
        return { detail: "Conversation not found", request_id: requestId };
      }
      return conv;
    },
  );

  // GET /conversations/:id/history — get persisted messages for rendering
  app.get<{ Params: { id: string }; Querystring: { after?: string; limit?: string } }>(
    "/conversations/:id/history",
    async (request, reply) => {
      const requestId = getOrCreateRequestId(request, reply);
      const userId = request.user!.id;
      const workspace = await requireOwnerWorkspace(userId);
      const conv = await getConversation(request.params.id);
      const ownsConversation = conv
        && (conv.workspace_id ? conv.workspace_id === workspace.id : conv.user_id === userId);
      if (!ownsConversation) {
        logOperationalEvent(app.log, "warn", "conversation.history.not_found", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          workspace_id: workspace.id,
          conversation_id: request.params.id,
        });
        reply.code(404);
        return { detail: "Conversation not found", request_id: requestId };
      }

      const { after, limit = "100" } = request.query;
      const validNumber = (value: string) => typeof value === "string" && /^(0|[1-9]\d{0,9})$/.test(value);
      if (after !== undefined && (!validNumber(after) || Number(after) > 2147483647
        || !validNumber(limit) || Number(limit) < 1 || Number(limit) > 200)) {
        reply.code(400);
        return { detail: "Invalid history cursor", request_id: requestId };
      }
      const cursor = after === undefined ? undefined : { after: Number(after), limit: Number(limit) };
      const agentRuns = await listRecentRuns(conv.id);
      const [timeline, activities] = await Promise.all([
        readConversationTimeline(conv.id, agentRuns[0], cursor),
        listRunActivitiesForRuns(agentRuns.map((run) => run.id)),
      ]);
      const agent_runs = agentRuns.map((run) => summarizeRun(
        run,
        activities.filter((activity) => activity.run_id === run.id),
      ));
      const response = { conversation: conv, ...timeline, agent_runs };
      if (!timeline.history_page) return response;
      const revision = createHash("sha256")
        .update(JSON.stringify([agent_runs, timeline.pending_actions]))
        .digest("base64url");
      return { ...response, history_page: { ...timeline.history_page, revision } };
    },
  );

  // GET /conversations/:id/stats — spending stats for a conversation tag
  app.get<{ Params: { id: string } }>(
    "/conversations/:id/stats",
    async (request, reply) => {
      const requestId = getOrCreateRequestId(request, reply);
      const userId = request.user!.id;
      const workspace = await requireOwnerWorkspace(userId);
      const conv = await getConversation(request.params.id);
      const ownsConversation = conv
        && (conv.workspace_id ? conv.workspace_id === workspace.id : conv.user_id === userId);
      if (!ownsConversation) {
        logOperationalEvent(app.log, "warn", "conversation.stats.not_found", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          workspace_id: workspace.id,
          conversation_id: request.params.id,
        });
        reply.code(404);
        return {
          status: "error",
          error: { code: "NOT_FOUND", message: "Conversation not found", request_id: requestId },
        };
      }
      if (!conv.tag) {
        logOperationalEvent(app.log, "warn", "conversation.stats.missing_tag", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          conversation_id: conv.id,
        });
        return {
          status: "ok",
          conversation: conv,
          message: "Conversation has no tag; stats require a tag to scope the query.",
          spending: [],
        };
      }

      const storage = await resolveWorkspaceStorage(workspace, {
        logger: app.log,
        requestId,
        userId,
        conversationId: conv.id,
      });
      if (!storage) {
        logOperationalEvent(app.log, "warn", "conversation.stats.ledger_config_unavailable", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          workspace_id: workspace.id,
          conversation_id: conv.id,
        });
        reply.code(400);
        return {
          status: "error",
          error: {
            code: "SETUP_REQUIRED",
            message: "Workspace ledger setup is incomplete",
            request_id: requestId,
          },
          conversation: conv,
          spending: [],
        };
      }

      const repo = await storage.acquireRepository();
      if (!repo) {
        logOperationalEvent(app.log, "warn", "conversation.stats.repo_unavailable", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          workspace_id: workspace.id,
          conversation_id: conv.id,
        });
        reply.code(400);
        return {
          status: "error",
          error: {
            code: "REPO_AUTH_FAILED",
            message: "Repository authorization failed. Reconnect GitHub or select an available repository.",
            request_id: requestId,
          },
          conversation: conv,
          spending: [],
        };
      }

      const statsReq: StatsRequest = {
        repo: { url: repo.url, token: repo.token },
        user_id: userId,
        request_id: requestId,
        conversation: { tag: conv.tag },
        ledger: storage.ledger,
      };

      logOperationalEvent(app.log, "info", "conversation.stats.dispatch.start", {
        ...requestLogContext(request, requestId),
        user_id: userId,
        workspace_id: workspace.id,
        conversation_id: conv.id,
      });
      const result = await dispatchStats(statsReq, {
        logger: app.log,
        requestId,
        userId,
        conversationId: conv.id,
      });

      if (result.ok && result.data) {
        await recordConversationStatsUsage(app, {
          requestId,
          userId,
          workspaceId: workspace.id,
          conversationId: conv.id,
          status: "succeeded",
          statusCode: result.status,
        });
        logOperationalEvent(app.log, "info", "conversation.stats.dispatch.completed", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          workspace_id: workspace.id,
          conversation_id: conv.id,
        });
        return { ...result.data, conversation: conv };
      }
      logOperationalEvent(app.log, "error", "conversation.stats.dispatch.failed", {
        ...requestLogContext(request, requestId),
        user_id: userId,
        workspace_id: workspace.id,
        conversation_id: conv.id,
        status_code: result.status,
      });
      await recordConversationStatsUsage(app, {
        requestId,
        userId,
        workspaceId: workspace.id,
        conversationId: conv.id,
        status: "failed",
        statusCode: result.status,
      });
      return {
        status: "error",
        error: {
          code: "INTERNAL_ERROR",
          message: "Agent-core stats request failed",
          request_id: requestId,
        },
        conversation: conv,
        spending: [],
      };
    },
  );
}

async function recordConversationStatsUsage(app: FastifyInstance, input: {
  requestId: string;
  userId: string;
  workspaceId: string;
  conversationId: string;
  status: string;
  statusCode: number;
}): Promise<void> {
  try {
    await recordRequestUsage({
      userId: input.userId,
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      requestId: input.requestId,
      eventType: "stats.request",
      status: input.status,
      metadata: {
        source: "conversation_stats",
        status_code: input.statusCode,
      },
    });
  } catch (error) {
    logOperationalEvent(app.log, "warn", "usage.stats.persist_failed", {
      request_id: input.requestId,
      user_id: input.userId,
      workspace_id: input.workspaceId,
      conversation_id: input.conversationId,
      ...safeError(error),
    });
  }
}

function summarizeRun(run: AgentRunRecord, activities: AgentRunActivityRecord[] = []) {
  return {
    id: run.id,
    conversation_id: run.conversation_id,
    workflow_id: run.workflow_id,
    triggering_message_id: run.triggering_message_id,
    triggering_action_id: run.triggering_action_id,
    final_assistant_message_id: run.final_assistant_message_id,
    status: run.status,
    phase: run.phase,
    client_request_id: run.client_request_id,
    request_id: run.request_id,
    context_manifest: run.context_manifest,
    failure_code: run.failure_code,
    failure_message: run.failure_message,
    failure_metadata: run.failure_metadata,
    started_at: run.started_at,
    ended_at: run.ended_at,
    created_at: run.created_at,
    updated_at: run.updated_at,
    activities: activities
      .filter((activity) => activity.visibility === "timeline" || activity.visibility === "details")
      .map(summarizeActivity),
  };
}

function summarizeActivity(activity: AgentRunActivityRecord) {
  return {
    id: activity.id,
    run_id: activity.run_id,
    event_id: activity.event_id,
    sequence: activity.sequence,
    category: activity.category,
    state: activity.state,
    phase: activity.phase,
    actor: activity.actor,
    task_id: activity.task_identifier,
    visibility: activity.visibility,
    display_key: activity.display_key,
    display_args: activity.display_args,
    safe_detail_summary: activity.safe_detail_summary,
    created_at: activity.created_at,
    updated_at: activity.updated_at,
  };
}
