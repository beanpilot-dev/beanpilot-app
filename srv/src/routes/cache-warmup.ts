import { FastifyInstance } from "fastify";
import { requireOwnerWorkspace } from "../db/workspaces.js";
import { recordRequestUsage } from "../db/usage-events.js";
import {
  getOrCreateRequestId,
  logOperationalEvent,
  requestLogContext,
  safeError,
} from "../lib/logging.js";
import { requireAuth } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { CacheWarmupRequest, dispatchCacheWarmup } from "../services/agent.js";
import { resolveWorkspaceStorage } from "../services/workspace-storage.js";

const WARMUP_COOLDOWN_MS = 45_000;

interface WarmupState {
  startedAt: number;
  inFlight: boolean;
}

const warmups = new Map<string, WarmupState>();

export default async function cacheWarmupRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);

  app.post("/agent/cache/warmup", { preHandler: rateLimit("cacheWarmup") }, async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    const userId = request.user!.id;
    const workspace = await requireOwnerWorkspace(userId);
    const now = Date.now();
    const existing = warmups.get(workspace.id);

    if (existing?.inFlight) {
      logOperationalEvent(app.log, "info", "cache_warmup.deduped", {
        ...requestLogContext(request, requestId),
        user_id: userId,
        workspace_id: workspace.id,
        reason: "already_running",
      });
      await recordCacheWarmupUsage(app, requestId, userId, workspace.id, "deduped", {
        reason: "already_running",
      });
      reply.code(202);
      return { status: "already_running", request_id: requestId };
    }

    if (existing && now - existing.startedAt < WARMUP_COOLDOWN_MS) {
      logOperationalEvent(app.log, "debug", "cache_warmup.deduped", {
        ...requestLogContext(request, requestId),
        user_id: userId,
        workspace_id: workspace.id,
        reason: "cooldown",
      });
      await recordCacheWarmupUsage(app, requestId, userId, workspace.id, "deduped", {
        reason: "cooldown",
      });
      reply.code(202);
      return { status: "cooldown", request_id: requestId };
    }

    warmups.set(workspace.id, { startedAt: now, inFlight: true });

    try {
      const storage = await resolveWorkspaceStorage(workspace, {
        logger: app.log,
        requestId,
        userId,
      });
      if (!storage) {
        warmups.set(workspace.id, { startedAt: now, inFlight: false });
        logOperationalEvent(app.log, "warn", "cache_warmup.ledger_config_unavailable", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          workspace_id: workspace.id,
        });
        await recordCacheWarmupUsage(app, requestId, userId, workspace.id, "skipped", {
          reason: "setup_required",
        });
        reply.code(202);
        return {
          status: "skipped",
          reason: "setup_required",
          request_id: requestId,
        };
      }

      const repo = await storage.acquireRepository();
      if (!repo) {
        warmups.set(workspace.id, { startedAt: now, inFlight: false });
        logOperationalEvent(app.log, "warn", "cache_warmup.repo_unavailable", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          workspace_id: workspace.id,
        });
        await recordCacheWarmupUsage(app, requestId, userId, workspace.id, "skipped", {
          reason: "repo_unavailable",
        });
        reply.code(202);
        return {
          status: "skipped",
          reason: "repo_unavailable",
          request_id: requestId,
        };
      }

      const agentReq: CacheWarmupRequest = {
        repo: { url: repo.url, token: repo.token },
        user_id: userId,
        request_id: requestId,
        ledger: storage.ledger,
      };

      void dispatchCacheWarmup(agentReq, {
        logger: app.log,
        requestId,
        userId,
      })
        .then((result) => {
          logOperationalEvent(app.log, result.ok ? "info" : "warn", "cache_warmup.dispatch.completed", {
            request_id: requestId,
            user_id: userId,
            workspace_id: workspace.id,
            status_code: result.status,
            agent_status: result.data?.status,
            cache_state: result.data?.cache_state,
            preflight_status: result.data?.preflight_status,
            error_code: result.data?.error?.code,
          });
          void recordCacheWarmupUsage(app, requestId, userId, workspace.id, result.ok ? "succeeded" : "failed", {
            status_code: result.status,
            agent_status: result.data?.status,
            cache_state: result.data?.cache_state,
            preflight_status: result.data?.preflight_status,
            error_code: result.data?.error?.code,
          });
        })
        .catch((error) => {
          logOperationalEvent(app.log, "warn", "cache_warmup.dispatch.failed", {
            request_id: requestId,
            user_id: userId,
            workspace_id: workspace.id,
            ...safeError(error),
          });
        })
        .finally(() => {
          const current = warmups.get(workspace.id);
          if (current) {
            warmups.set(workspace.id, { ...current, inFlight: false });
          }
        });
    } catch (error) {
      const current = warmups.get(workspace.id);
      if (current) {
        warmups.set(workspace.id, { ...current, inFlight: false });
      }
      throw error;
    }

    logOperationalEvent(app.log, "info", "cache_warmup.dispatch.accepted", {
      ...requestLogContext(request, requestId),
      user_id: userId,
      workspace_id: workspace.id,
    });
    await recordCacheWarmupUsage(app, requestId, userId, workspace.id, "accepted", {
      source: "cache_warmup",
    });
    reply.code(202);
    return { status: "accepted", request_id: requestId };
  });
}

async function recordCacheWarmupUsage(
  app: FastifyInstance,
  requestId: string,
  userId: string,
  workspaceId: string,
  status: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  try {
    await recordRequestUsage({
      userId,
      workspaceId,
      requestId,
      eventType: "cache_warmup.request",
      status,
      metadata: { source: "cache_warmup", ...metadata },
    });
  } catch (error) {
    logOperationalEvent(app.log, "warn", "usage.cache_warmup.persist_failed", {
      request_id: requestId,
      user_id: userId,
      workspace_id: workspaceId,
      ...safeError(error),
    });
  }
}
