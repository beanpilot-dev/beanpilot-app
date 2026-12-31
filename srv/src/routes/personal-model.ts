import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { config } from "../config.js";
import { browserMutationError } from "../lib/mcp-browser.js";
import { getOrCreateRequestId, logOperationalEvent } from "../lib/logging.js";
import { requireAuth } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { modelRuntimeReady, modelScope } from "../services/model-policy.js";
import { revokeGrants } from "../services/personal-relay.js";
import {
  modelStatus, ModelError, personalCredential, retirePersonal, savePersonal, verifyPersonal,
} from "../services/personal-vault.js";

const verify = personalCredential.extend({ recipient_id: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional() });
const save = personalCredential.extend({
  proof: z.string().regex(/^[A-Za-z0-9_-]{43}$/), version: z.uuid().nullable(),
});
const remove = z.strictObject({ version: z.uuid() });

function failure(request: FastifyRequest, reply: FastifyReply, error: unknown) {
  const requestId = getOrCreateRequestId(request, reply);
  const code = error instanceof ModelError ? error.code : "model_unavailable";
  logOperationalEvent(request.log, "warn", "model.management.failed", {
    request_id: requestId, user_id: request.user?.id, reason: code,
  });
  return reply.code(modelStatus[code]).send({ code, request_id: requestId });
}

export default async function personalModelRoutes(app: FastifyInstance): Promise<void> {
  if (config.demo) return;
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Vary", "Cookie, Authorization");
    if (request.headers.authorization || browserMutationError(request)) {
      return reply.code(403).send({ code: "model_unauthorized", request_id: getOrCreateRequestId(request, reply) });
    }
  });
  // JSON parser diagnostics can include input fragments. The public error
  // surface for this plugin is deliberately restricted to fixed reason codes.
  app.setErrorHandler((_error, request, reply) => failure(request, reply, new ModelError("model_invalid")));
  app.addHook("preHandler", requireAuth);
  app.addHook("preHandler", rateLimit("auth"));
  for (const action of ["verify", "save", "remove"] as const) {
    app.post(`/models/${action}`, { bodyLimit: 4096 }, async (request, reply) => {
      const requestId = getOrCreateRequestId(request, reply);
      try {
        const scope = await modelScope(request.user!.id);
        if (action === "remove") {
          const parsed = remove.safeParse(request.body);
          if (!parsed.success) throw new ModelError("model_invalid");
          await retirePersonal(scope, parsed.data.version, "remove");
          revokeGrants(scope, parsed.data.version);
        } else {
          if (action === "verify") {
            const parsed = verify.safeParse(request.body);
            if (!parsed.success) throw new ModelError("model_invalid");
            if (!await modelRuntimeReady(parsed.data)) throw new ModelError("model_unavailable");
            return await verifyPersonal(scope, request.session!.id, parsed.data, requestId, request.signal);
          }
          const parsed = save.safeParse(request.body);
          if (!parsed.success) throw new ModelError("model_invalid");
          if (!await modelRuntimeReady(parsed.data)) throw new ModelError("model_unavailable");
          await savePersonal(scope, request.session!.id, parsed.data);
          if (parsed.data.version) revokeGrants(scope, parsed.data.version);
        }
        logOperationalEvent(request.log, "info", "model.management.completed", {
          request_id: requestId, user_id: scope.userId, workspace_id: scope.workspaceId, action,
        });
        return { ok: true };
      } catch (error) {
        return failure(request, reply, error);
      }
    });
  }
}
