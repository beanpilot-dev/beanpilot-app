import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { PageRequest } from "../db/approval-inbox.js";
import { getOrCreateRequestId, logOperationalEvent } from "../lib/logging.js";
import { browserCsrfToken } from "../lib/mcp-browser.js";
import { requireAuth } from "../middleware/auth.js";
import { approvalPage, approvalSummary, chatApproval } from "../services/approval-inbox.js";

const pageSchema = z.strictObject({
  section: z.enum(["pending", "follow_up", "recent"]).default("pending"),
  source: z.enum(["all", "chat", "mcp"]).default("all"),
  limit: z.string().regex(/^(?:[1-9]|[1-4]\d|50)$/).default("10"),
  cursor: z.string().regex(/^[A-Za-z0-9_-]{1,512}$/).optional(),
});

function pageRequest(query: unknown): PageRequest | null {
  const parsed = pageSchema.safeParse(query);
  if (!parsed.success) return null;
  const { section, source, cursor, limit } = parsed.data;
  const page = { section, source, limit: Number(limit) };
  if (!cursor) return page;
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!Array.isArray(value) || value.length !== 4 || value[0] !== section || value[1] !== source
      || !Number.isSafeInteger(value[2]) || typeof value[3] !== "string"
      || !/^(?:chat|mcp):[A-Za-z0-9_-]{1,160}$/.test(value[3])) return null;
    return { ...page, cursor: { rank: value[2], key: value[3] } };
  } catch {
    return null;
  }
}

async function respond(
  request: FastifyRequest, reply: FastifyReply, load: (csrf: string) => Promise<object | null>,
) {
  const request_id = getOrCreateRequestId(request, reply);
  const csrf = browserCsrfToken(request, reply);
  if (!request.user || !request.session || request.user.id !== request.session.userId) {
    return reply.code(401).send({ detail: "Browser session required", request_id });
  }
  try {
    const result = await load(csrf);
    if (!result) return reply.code(404).send({ detail: "Review unavailable", request_id });
    return { status: "ok", request_id, now: new Date().toISOString(), ...result };
  } catch {
    logOperationalEvent(request.log, "warn", "approvals.read.unavailable", { request_id, user_id: request.user.id });
    return reply.code(503).send({ detail: "Review unavailable", request_id });
  }
}

export default async function approvalRoutes(app: FastifyInstance) {
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Vary", "Cookie, Authorization");
    if (request.headers.authorization) return reply.code(401).send({
      detail: "Browser session required", request_id: getOrCreateRequestId(request, reply),
    });
  });
  app.addHook("preHandler", requireAuth);

  app.get("/approvals/summary", async (request, reply) =>
    respond(request, reply, () => approvalSummary(request.session!)));

  app.get("/approvals", async (request, reply) => {
    const page = pageRequest(request.query);
    if (!page) return reply.code(400).send({ detail: "Invalid page", request_id: getOrCreateRequestId(request, reply) });
    return respond(request, reply, () => approvalPage(request.session!, page));
  });

  app.get<{ Params: { id: string } }>("/approvals/chat/:id", async (request, reply) =>
    respond(request, reply, async csrf_token => {
      if (!/^[A-Za-z0-9_-]{1,160}$/.test(request.params.id)) return null;
      const result = await chatApproval(request.session!, request.params.id);
      return result && { ...result, csrf_token };
    }));
}
