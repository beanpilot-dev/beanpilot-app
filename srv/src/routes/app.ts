import { FastifyInstance } from "fastify";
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
