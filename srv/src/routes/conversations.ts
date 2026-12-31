import { config } from "../config.js";
import { createHash } from "node:crypto";
import { FastifyInstance } from "fastify";
import { v4 as uuid } from "uuid";
import { createConversation, getConversation } from "../db/conversations.js";
import { readConversationProgress, readConversationTimeline } from "../services/conversation-history.js";
import { listRunActivitiesForRuns } from "../db/agent-runs.js";
import { readToolDetails, storedToolRunsForMessages } from "../db/tool-details.js";
import { conversationsWithApprovals } from "../services/approval-inbox.js";
import { summarizeRun } from "../services/run-summary.js";
import { browserCsrfToken } from "../lib/mcp-browser.js";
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
    if (!conv) return reply.code(409).send({
      detail: "Workspace ledger setup is incomplete", request_id: getOrCreateRequestId(request, reply),
    });
    reply.code(201);
    return conv;
  });

  // GET /conversations — list user's conversations
  app.get("/conversations", async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Vary", "Cookie, Authorization");
    return conversationsWithApprovals(request.user!.id, request.session);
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

  app.get<{ Params: { id: string; runId: string } }>(
    "/conversations/:id/runs/:runId/tool-details",
    async (request, reply) => {
      reply.header("Cache-Control", "no-store").header("Vary", "Cookie, Authorization");
      const owner = request.standaloneOwner;
      const { id, runId } = request.params;
      const notFound = () => reply.code(404).send({ detail: "Not found" });
      if (!owner || !request.session || request.headers.authorization
        || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || !/^[a-zA-Z0-9_-]{1,128}$/.test(runId)) return notFound();
      const details = await readToolDetails({
        userId: owner.userId, workspaceId: owner.workspace.id, binding: owner.binding, conversationId: id, runId,
      }, request.session.id);
      if (!details) return notFound();
      return { run_id: runId, tool_details: details };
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
      const ownsConversation = conv && conv.user_id === userId && conv.workspace_id === workspace.id;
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
      const { runs: agentRuns, publication_states } = await readConversationProgress(conv.id);
      const [timeline, activities] = await Promise.all([
        readConversationTimeline(conv.id, agentRuns[0], cursor),
        listRunActivitiesForRuns(agentRuns.map((run) => run.id)),
      ]);
      const agent_runs = agentRuns.map((run) => summarizeRun(
        run,
        activities.filter((activity) => activity.run_id === run.id),
      ));
      // Decorate this HTTP response only. SSE snapshots, model context and
      // the shared message store must not acquire persistent run locators.
      const owner = request.standaloneOwner;
      const stored = owner && request.session && !request.headers.authorization
        ? await storedToolRunsForMessages({
          userId, workspaceId: workspace.id, conversationId: conv.id, binding: owner.binding,
        }, request.session.id, timeline.structured_messages.filter(row => row.role === "assistant").map(row => row.id))
        : undefined;
      const structured_messages = stored?.size ? timeline.structured_messages.map(row => {
        const run = stored.get(row.id);
        return run ? { ...row, stored_tool_run: run } : row;
      }) : timeline.structured_messages;
      if ((await getConversation(conv.id))?.user_id !== userId) {
        return reply.code(404).send({ detail: "Conversation not found", request_id: requestId });
      }
      if (!config.demo) {
        browserCsrfToken(request, reply);
        reply.header("Cache-Control", "no-store").header("Vary", "Cookie, Authorization");
      }
      const response = { conversation: conv, ...timeline, structured_messages, agent_runs, publication_states };
      if (!timeline.history_page) return response;
      const revision = createHash("sha256")
        .update(JSON.stringify([agent_runs, timeline.pending_actions, publication_states]))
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
      const ownsConversation = conv && conv.user_id === userId && conv.workspace_id === workspace.id;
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
          spending: [],
        };
      }

      const statsReq: StatsRequest = {
        repo,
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
        if (storage.kind === "github" && !await storage.isLedgerCurrent()) {
          return reply.code(404).send({ detail: "Conversation not found", request_id: requestId });
        }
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
