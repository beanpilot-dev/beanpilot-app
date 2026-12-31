import { FastifyInstance } from "fastify";
import { requireOwnerWorkspace } from "../db/workspaces.js";
import { recordRequestUsage } from "../db/usage-events.js";
import { getOrCreateRequestId, logOperationalEvent, requestLogContext, safeError } from "../lib/logging.js";
import { requireAuth } from "../middleware/auth.js";
import { AccountsRequest, dispatchAccounts } from "../services/agent.js";
import { resolveWorkspaceStorage } from "../services/workspace-storage.js";

export default async function accountRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);

  app.get("/accounts", async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    const userId = request.user!.id;
    const workspace = await requireOwnerWorkspace(userId);

    const storage = await resolveWorkspaceStorage(workspace, {
      logger: app.log,
      requestId,
      userId,
    });
    if (!storage) {
      logOperationalEvent(app.log, "warn", "accounts.ledger_config_unavailable", {
        ...requestLogContext(request, requestId),
        user_id: userId,
        workspace_id: workspace.id,
      });
      reply.code(400);
      return {
        status: "error",
        error: {
          code: "SETUP_REQUIRED",
          message: "Workspace ledger setup is incomplete",
          request_id: requestId,
        },
        accounts: [],
        raw_accounts: [],
      };
    }

    const repo = await storage.acquireRepository();
    if (!repo) {
      logOperationalEvent(app.log, "warn", "accounts.repo_unavailable", {
        ...requestLogContext(request, requestId),
        user_id: userId,
        workspace_id: workspace.id,
      });
      reply.code(400);
      return {
        status: "error",
        error: {
          code: "REPO_AUTH_FAILED",
          message: "Repository authorization failed. Reconnect GitHub or select an available repository.",
          request_id: requestId,
        },
        accounts: [],
        raw_accounts: [],
      };
    }

    const agentReq: AccountsRequest = {
      repo,
      user_id: userId,
      request_id: requestId,
      ledger: storage.ledger,
    };

    logOperationalEvent(app.log, "info", "accounts.dispatch.start", {
      ...requestLogContext(request, requestId),
      user_id: userId,
      workspace_id: workspace.id,
    });
    const result = await dispatchAccounts(agentReq, {
      logger: app.log,
      requestId,
      userId,
    });

    if (result.ok && result.data) {
      await recordAccountsUsage(app, requestId, userId, workspace.id, "succeeded", {
        status_code: result.status,
      });
      logOperationalEvent(app.log, "info", "accounts.dispatch.completed", {
        ...requestLogContext(request, requestId),
        user_id: userId,
        workspace_id: workspace.id,
      });
      if (storage.kind === "github" && !await storage.isLedgerCurrent()) {
        return reply.code(409).send({
          status: "error", accounts: [], raw_accounts: [],
          error: { code: "REPO_AUTH_FAILED", message: "Ledger selection changed", request_id: requestId },
        });
      }
      return result.data;
    }

    logOperationalEvent(app.log, "error", "accounts.dispatch.failed", {
      ...requestLogContext(request, requestId),
      user_id: userId,
      workspace_id: workspace.id,
      status_code: result.status,
    });
    await recordAccountsUsage(app, requestId, userId, workspace.id, "failed", {
      status_code: result.status,
    });
    reply.code(502);
    return {
      status: "error",
      error: {
        code: "AGENT_CORE_ERROR",
        message: "Agent-core accounts request failed",
        request_id: requestId,
      },
      accounts: [],
      raw_accounts: [],
    };
  });
}

async function recordAccountsUsage(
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
      eventType: "accounts.request",
      status,
      metadata: { source: "accounts", ...metadata },
    });
  } catch (error) {
    logOperationalEvent(app.log, "warn", "usage.accounts.persist_failed", {
      request_id: requestId,
      user_id: userId,
      workspace_id: workspaceId,
      ...safeError(error),
    });
  }
}
