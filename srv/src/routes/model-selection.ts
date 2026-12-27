import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { config } from "../config.js";
import { getOrCreateRequestId, logOperationalEvent } from "../lib/logging.js";
import { browserCsrfToken, browserMutationError } from "../lib/mcp-browser.js";
import { requireAuth } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { choiceInput, modelScope, selectionState, selectModel } from "../services/model-policy.js";
import { ModelError, modelStatus } from "../services/personal-vault.js";
import { guidePanel, ownerDocument } from "../services/guide-context.js";
import { decideGuide, reviewDecision, editDocument, documentEdit } from "../services/guide-reviews.js";

const conversation = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const switchBody = choiceInput.extend({ conversation_id: conversation, confirm: z.literal(true) });

export default async function modelSelectionRoutes(app: FastifyInstance) {
  if (config.demo) return;
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Vary", "Cookie, Authorization");
    if (request.headers.authorization || (request.method === "POST" && browserMutationError(request))) {
      return reply.code(403).send({ code: "model_unauthorized", request_id: getOrCreateRequestId(request, reply) });
    }
  });
  app.addHook("preHandler", requireAuth);
  app.setErrorHandler((error, request, reply) => {
    const code = error instanceof ModelError ? error.code : "model_invalid";
    return reply.code(modelStatus[code]).send({ code, request_id: getOrCreateRequestId(request, reply) });
  });
  app.get("/models", { preHandler: rateLimit("authenticatedUser") }, async (request, reply) => {
    const query = z.strictObject({ conversation_id: conversation.optional() }).parse(request.query);
    const scope = await modelScope(request.user!.id);
    const { response } = await selectionState(scope, query.conversation_id);
    return { ...response, csrf_token: browserCsrfToken(request, reply) };
  });
  app.get("/models/guide", { preHandler: rateLimit("authenticatedUser") }, async (request, reply) => {
    const query = z.strictObject({ conversation_id: conversation.optional() }).parse(request.query);
    const panel = await guidePanel(request.user!.id, getOrCreateRequestId(request, reply), query.conversation_id);
    return { ...panel, csrf_token: browserCsrfToken(request, reply) };
  });
  app.get("/models/guide/document", { preHandler: rateLimit("authenticatedUser") }, async (request, reply) => {
    const doc = await ownerDocument(request.user!.id, getOrCreateRequestId(request, reply));
    return { ...doc, csrf_token: browserCsrfToken(request, reply) };
  });
  app.post("/models/guide/document", { bodyLimit: 4096, preHandler: rateLimit("authenticatedUser") }, async (request, reply) => {
    return editDocument(request.user!.id, getOrCreateRequestId(request, reply), documentEdit.parse(request.body));
  });
  app.post("/models/guide/review", { bodyLimit: 1024, preHandler: rateLimit("authenticatedUser") }, async (request, reply) => {
    return decideGuide(request.user!.id, getOrCreateRequestId(request, reply), reviewDecision.parse(request.body));
  });
  for (const action of ["default", "switch"]) {
    app.post("/models/" + action, { bodyLimit: 1024, preHandler: rateLimit("auth") }, async (request, reply) => {
      const input = action === "default" ? choiceInput.parse(request.body) : switchBody.parse(request.body);
      const scope = await modelScope(request.user!.id);
      const conversationId = "conversation_id" in input ? String(input.conversation_id) : "";
      await selectModel(scope, conversationId, input, "change");
      logOperationalEvent(request.log, "info", "model.selection.updated", {
        request_id: getOrCreateRequestId(request, reply), user_id: scope.userId,
        workspace_id: scope.workspaceId, conversation_id: conversationId || undefined, action,
      });
      return { ok: true };
    });
  }
}
