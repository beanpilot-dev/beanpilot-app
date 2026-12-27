import { FastifyInstance } from "fastify";
import { getPool } from "../db/pool.js";
import { modelScope, selectionState } from "../services/model-policy.js";
import { config } from "../config.js";
import { getStandaloneOwner } from "../db/standalone.js";
import { getOrCreateRequestId, logOperationalEvent } from "../lib/logging.js";
import { requireAuth } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { checkStandaloneWorkspace } from "../services/standalone-runtime.js";

export default async function appRoutes(app: FastifyInstance) {
  app.get("/app/mode", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (config.standalone) return { mode: "standalone", initialized: Boolean(await getStandaloneOwner()) };
    return { mode: config.demo ? "demo" : "hosted" };
  });
  if (config.standalone) {
    app.get("/app/standalone-workspace", {
      preHandler: [requireAuth, rateLimit("cacheWarmup")],
    }, async (request, reply) => {
      const requestId = getOrCreateRequestId(request, reply);
      const owner = request.standaloneOwner!;
      const status = await checkStandaloneWorkspace(owner.userId, requestId, owner.binding);
      logOperationalEvent(request.log, status === "ready" ? "info" : "warn", "standalone.workspace.checked", {
        request_id: requestId, user_id: owner.userId, workspace_id: owner.workspace.id, reason: status,
      });
      reply.header("Cache-Control", "no-store");
      return { status, branch: owner.binding.branch, request_id: requestId };
    });
  }
  if (!config.demo) {
    // Match route availability after authentication. Ledger readiness remains
    // a separate check, so a failed preflight never hides the repair path.
    app.get("/app/capabilities", { preHandler: requireAuth }, async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      let canCreateConversation = !config.standalone && Boolean(config.llmApiKey);
      let canReadConversations = canCreateConversation;
      let canManageModels = false;
      let hasModelSettings = false;
      if (config.personalModels || config.modelHistory.present) {
        const scope = await modelScope(request.user!.id);
        const { response } = await selectionState(scope);
        const previousSelection = await getPool().query(
          "SELECT 1 FROM model_selections WHERE workspace_id=$1 AND binding_id=$2 AND user_id=$3 LIMIT 1",
          [scope.workspaceId, scope.bindingId, scope.userId]);
        hasModelSettings = response.can_manage || Boolean(response.personal || previousSelection.rowCount);
        canManageModels = hasModelSettings;
        if (hasModelSettings || config.standalone) canCreateConversation = Boolean(response.selected?.available);
        if (scope.binding || !canCreateConversation) {
          const previous = await getPool().query(`SELECT 1 FROM conversations WHERE workspace_id=$1 AND user_id=$2
            AND standalone_binding_id IS NOT DISTINCT FROM $3::text LIMIT 1`, [scope.workspaceId, scope.userId, scope.binding ? scope.bindingId : null]);
          canReadConversations = canCreateConversation || Boolean(previous.rowCount);
          if (scope.binding) hasModelSettings ||= canReadConversations;
        } else canReadConversations = true;
      } else if (!config.standalone && !canReadConversations) {
        const previous = await getPool().query("SELECT 1 FROM conversations WHERE user_id=$1 LIMIT 1", [request.user!.id]);
        canReadConversations = Boolean(previous.rowCount);
      }
      return {
        canCreateConversation, canReadConversations, canManageModels, hasModelSettings,
        hasBuiltinModel: !config.standalone && Boolean(config.llmApiKey),
        canApprove: canReadConversations || config.mcpEnabled,
        canManageConnections: config.mcpEnabled,
        showContextInspector: config.showContextInspector,
        enableChatAttachments: config.enableChatAttachments,
      };
    });
    app.get("/app/origins", async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
      return { appOrigin: config.frontendUrl, siteOrigin: config.siteUrl };
    });
  }
  app.get("/app/feature-flags", async () => ({
    showContextInspector: config.showContextInspector,
    enableChatAttachments: config.enableChatAttachments,
  }));
}
