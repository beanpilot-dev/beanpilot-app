import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { browserCsrfToken, browserMutationError } from "../lib/mcp-browser.js";
import { getOrCreateRequestId, logOperationalEvent } from "../lib/logging.js";
import { requireOwnerWorkspace } from "../db/workspaces.js";
import { accessReference, ownerAccess, disableManagement, recordAccess } from "../db/ledger-access.js";
import { AccessError, inspectAccess, manageAccess } from "../services/ledger-management.js";

const action = z.union([
  z.strictObject({ action: z.literal("check") }),
  z.strictObject({ action: z.enum(["preview", "disable"]), access_id: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.strictObject({ action: z.literal("confirm"), preview_id: z.string().regex(/^[a-f0-9]{64}$/) }),
]);

export default async function ledgerAccessRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Vary", "Cookie, Authorization");
    if (request.headers.authorization || (request.method === "POST" && browserMutationError(request))) {
      return reply.code(403).send({ code: "BROWSER_REQUIRED", request_id: getOrCreateRequestId(request, reply) });
    }
  });
  async function handle(request: FastifyRequest, reply: FastifyReply) {
    const requestId = getOrCreateRequestId(request, reply);
    const userId = request.user!.id;
    const csrf_token = browserCsrfToken(request, reply);
    const workspace = await requireOwnerWorkspace(userId);
    const workspaceId = workspace.id;
    const scope = { userId, requestId, workspaceId };
    try {
      if (request.method === "GET") return { csrf_token, ...await inspectAccess(scope, false) };
      const parsed = action.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ code: "INVALID_REQUEST", request_id: requestId });
      if (parsed.data.action === "disable") {
        const current = await ownerAccess(userId, workspaceId);
        if (!current || accessReference(current) !== parsed.data.access_id || !await disableManagement(current)) {
          throw new AccessError("BINDING_MISMATCH");
        }
        await recordAccess(request.log, userId, workspaceId, requestId, "disabled");
        return { status: "disabled" };
      }
      if (parsed.data.action === "check") return { csrf_token, ...await inspectAccess(scope, true) };
      const result = await manageAccess(scope, parsed.data);
      if (result.status === "success") {
        await recordAccess(request.log, userId, workspaceId, requestId,
          result.kind === "install" ? "installed" : "adopted", result.head_sha);
      }
      return result;
    } catch (error) {
      const code = error instanceof AccessError ? error.code : "RUNTIME_UNAVAILABLE";
      logOperationalEvent(request.log, "warn", "ledger.access.unavailable", {
        user_id: userId, workspace_id: workspaceId, request_id: requestId, reason: code,
      });
      // The owner must be able to turn off management even if Git or Core is down.
      const current = request.method === "GET" && await ownerAccess(userId, workspaceId).catch(() => undefined);
      return reply.code(code === "RUNTIME_UNAVAILABLE" ? 503 : 409).send({
        code, request_id: requestId, csrf_token,
        ...(current && current.enabled && { management_enabled: true, access_id: accessReference(current) }),
      });
    }
  }
  app.get("/workspace/ledger/access", { preHandler: rateLimit("authenticatedUser") }, handle);
  app.post("/workspace/ledger/access", { preHandler: rateLimit("onboardingMutation") }, handle);
}
