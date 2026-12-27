import type { FastifyInstance } from "fastify";
import { seedGuest } from "./services/guest-seed.js";
import { randomBytes, randomUUID } from "node:crypto";
import { fromNodeHeaders } from "better-auth/node";
import { config } from "./config.js";
import { getPool } from "./db/pool.js";
import { ensureDefaultWorkspace } from "./db/workspaces.js";
import { auth } from "./lib/auth.js";
import { getOrCreateRequestId, logOperationalEvent } from "./lib/logging.js";
import { rateLimit } from "./middleware/rate-limit.js";
import { demoBinding } from "./services/demo-binding.js";
import { ephemeralLedger } from "./services/workspace-storage.js";
import { InMemoryRateLimiter } from "./services/rate-limit.js";

export async function installGuestAccess(app: FastifyInstance): Promise<void> {
  if (
    !config.demo ||
    new URL(config.databaseUrl).pathname !== "/beanpilot_demo" ||
    config.allowOpenRegistration ||
    !config.betterAuthSecret ||
    config.githubAppId ||
    config.githubAppPrivateKeyPath ||
    config.smtpHost ||
    config.enableLocalAdminPanel ||
    config.mcpEnabled ||
    config.enableChatAttachments ||
    process.env.OPENAI_API_KEY
  ) {
    throw new Error("Demo requires isolated settings");
  }
  const database = await getPool().query("SELECT current_database() AS name");
  if (database.rows[0]?.name !== "beanpilot_demo") throw new Error("Guest database required");
  const origin = new URL(config.frontendUrl).origin;
  const lifetime = 30 * 60_000;
  const guests = new Map<
    string,
    { userId: string; workspaceId: string; cookie: string; expires: number; turns: number }
  >();
  const budget = new InMemoryRateLimiter();
  let creating = 0;
  let chatting = 0;

  async function sweep() {
    for (const [key, guest] of guests) if (guest.expires <= Date.now()) guests.delete(key);
    // This service owns a dedicated tmpfs database. Remove workspaces before their owners.
    await getPool().query(`DELETE FROM workspace_activity WHERE workspace_id IN (
      SELECT m.workspace_id FROM workspace_members m JOIN "user" u ON m.user_id = u.id
      JOIN workspaces w ON w.id = m.workspace_id
      WHERE w.storage_kind = 'ephemeral' AND m.role = 'owner' AND u.email LIKE '%@guest.invalid' AND u."createdAt" < now() - interval '40 minutes'
    )`);
    await getPool().query(`
      DELETE FROM workspaces WHERE storage_kind = 'ephemeral' AND id IN (
        SELECT m.workspace_id FROM workspace_members m JOIN "user" u ON m.user_id = u.id
        WHERE m.role = 'owner' AND u.email LIKE '%@guest.invalid' AND u."createdAt" < now() - interval '40 minutes'
      )`);
    await getPool().query(`DELETE FROM "user" u WHERE u.email LIKE '%@guest.invalid'
      AND u."createdAt" < now() - interval '40 minutes'
      AND NOT EXISTS (SELECT 1 FROM workspace_members m WHERE m.user_id = u.id)`);
  }

  app.setErrorHandler((_error, request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    logOperationalEvent(app.log, "warn", "demo.request.failed", { request_id: requestId });
    return reply.code(503).send({ detail: "Demo unavailable", request_id: requestId });
  });
  app.addHook("onRequest", (request, reply, done) => {
    const id = getOrCreateRequestId(request, reply);
    reply.header("Cache-Control", "no-store");
    if (request.method !== "GET" && request.headers.origin !== origin) {
      reply.code(403).send({ detail: "Invalid origin", request_id: id });
      return;
    }
    delete request.headers.cookie;
    delete request.headers.authorization;
    if (request.routeOptions.url === "/demo/session" || request.routeOptions.url === "/health") return done();
    if (
      Object.values(request.params as Record<string, string>).some((value) => !/^[a-f0-9]{32}$/.test(value))
    ) {
      reply.code(404).send({ detail: "Not found", request_id: id });
      return;
    }
    const key = request.headers["x-demo-session"];
    delete request.headers["x-demo-session"];
    const guest = typeof key === "string" ? guests.get(key) : null;
    if (typeof key !== "string" || !guest || guest.expires <= Date.now()) {
      reply.code(401).send({ detail: "Demo expired. Reload to start over.", request_id: id });
      return;
    }
    request.headers.cookie = guest.cookie;
    demoBinding.run({
      userId: guest.userId, workspaceId: guest.workspaceId, key,
      isActive: () => guests.get(key) === guest && guest.expires > Date.now(),
    }, done);
  });
  // Account for actual work until the handler settles, even on client disconnect.
  app.addHook("onRoute", (route) => {
    const start = route.url === "/demo/session";
    if (!start && route.url !== "/chat") return;
    const handler = route.handler;
    route.handler = async function (request, reply) {
      if (start ? creating >= 6 || guests.size + creating >= 150 : chatting >= 4) {
        return reply
          .code(429)
          .send({ detail: "Demo limit reached", request_id: getOrCreateRequestId(request, reply) });
      }
      if (start) creating++;
      else chatting++;
      try {
        return await handler.call(this, request, reply);
      } finally {
        if (start) creating--;
        else chatting--;
      }
    };
  });
  app.addHook("preHandler", async (request, reply) => {
    const route = request.routeOptions.url;
    if (route === "/health") return;
    const id = getOrCreateRequestId(request, reply);
    // A revision supersedes the proposal first, then the UI dispatches one /chat.
    const revision = Boolean(route?.includes("request-changes"));
    const model = route === "/chat" || revision;
    if (model && !config.llmApiKey) return reply.code(503).send({ detail: "Demo chat is offline.", request_id: id });
    if (model) {
      if (revision) {
        const instructions = (request.body as { instructions?: unknown })?.instructions;
        if (typeof instructions !== "string" || !instructions.trim() || instructions.length > 2000) {
          return reply.code(400).send({ detail: "Invalid demo revision", request_id: id });
        }
      }
      const guest = guests.get(demoBinding.getStore()!.key);
      if (!guest || guest.turns >= 12 || chatting >= 4) {
        return reply.code(429).send({ detail: "Demo limit reached", request_id: id });
      }
      const decision = await budget.check({
        checkOnly: revision,
        policyName: "chat",
        subject: { type: "ip", key: request.ip },
        policy: { max: 30, windowSeconds: 3600, failClosed: true },
      });
      if (!decision.allowed) return reply.code(429).send({ detail: "Demo limit reached", request_id: id });
    }
    if (route === "/conversations" && request.method === "POST") {
      const decision = await budget.check({
        policyName: "authenticatedUser",
        subject: { type: "user", key: demoBinding.getStore()!.userId },
        policy: { max: 12, windowSeconds: lifetime / 1000, failClosed: true },
      });
      if (!decision.allowed) return reply.code(429).send({ detail: "Demo limit reached", request_id: id });
    }
    if (route === "/chat") {
      const body = request.body as {
        message?: unknown;
        file_paths?: unknown;
        context_id?: unknown;
        client_request_id?: unknown;
      };
      if (
        typeof body?.message !== "string" ||
        body.message.length > 2000 ||
        (body.context_id !== undefined &&
          (typeof body.context_id !== "string" || !/^[a-f0-9]{32}$/.test(body.context_id))) ||
        (body.client_request_id !== undefined &&
          (typeof body.client_request_id !== "string" || !/^[a-f0-9-]{36}$/.test(body.client_request_id))) ||
        (body.file_paths !== undefined && (!Array.isArray(body.file_paths) || body.file_paths.length))
      ) {
        return reply.code(400).send({ detail: "Invalid demo message", request_id: id });
      }
    }
    if (model) {
      const decision = await budget.check({
        checkOnly: revision,
        policyName: "chat",
        subject: { type: "user", key: "demo-global" },
        policy: { max: 150, windowSeconds: 86400, failClosed: true },
      });
      const guest = guests.get(demoBinding.getStore()!.key);
      if (!decision.allowed || !guest || chatting >= 4 || (!revision && ++guest.turns > 12)) {
        return reply.code(429).send({ detail: "Demo limit reached", request_id: id });
      }
    }
  });
  app.post("/demo/session", { preHandler: rateLimit("auth") }, async (request, reply) => {
    for (const [key, max, windowSeconds] of [
      ["starts", 60, 60],
      ["retention", 250, 3900],
    ] as const) {
      const decision = await budget.check({
        policyName: "auth",
        subject: { type: "user", key },
        policy: { max, windowSeconds, failClosed: true },
      });
      if (!decision.allowed) {
        return reply.code(429).send({ detail: "Demo busy", request_id: getOrCreateRequestId(request, reply) });
      }
    }
    const zh = String((request.body as { locale?: string })?.locale).startsWith("zh");
    const result = await auth.api.signUpEmail({
      returnHeaders: true,
      body: {
        name: "BeanPilot Demo",
        email: randomUUID() + "@guest.invalid",
        password: randomBytes(32).toString("hex"),
      },
    });
    const cookie = result.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    if (!cookie) throw new Error("Demo session missing");
    const userId = result.response.user.id;
    const workspace = await ensureDefaultWorkspace(
      userId, result.response.user.name, result.response.user.email, "ephemeral",
    );
    const conversationId = await seedGuest(userId, workspace.id, zh, getOrCreateRequestId(request, reply));
    const guest = randomBytes(32).toString("hex");
    if (reply.raw.destroyed) return;
    guests.set(guest, { userId, workspaceId: workspace.id, cookie, expires: Date.now() + lifetime, turns: 0 });
    return { guest, conversationId };
  });
  app.get("/api/auth/get-session", async (request) => {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!session) return null;
    return {
      user: session.user,
      session: { id: session.session.id, userId: session.user.id, expiresAt: session.session.expiresAt },
    };
  });
  for (const path of ["/api/auth/sign-out", "/demo/end"]) {
    app.post(path, async () => {
      guests.delete(demoBinding.getStore()!.key);
      return { success: true };
    });
  }
  app.get("/github/status", async () => ({
    workspace: {
      id: demoBinding.getStore()!.workspaceId,
      name: "BeanPilot Demo",
      integration_status: "ready",
      integration_status_reason: null,
    },
    ledger_snapshot: {
      ...ephemeralLedger,
      setup_status: "completed",
      validation_status: "valid",
      validated_revision: null,
      validated_at: null,
    },
  }));
  // The initial tagged report already reads the ledger. Skip the long-lived warmup map.
  app.post("/agent/cache/warmup", async (_, reply) => reply.code(202).send({ status: "skipped" }));
  app.get("/mcp/connections", async () => ({ connections: [], csrf_token: "" }));
  await sweep();
  const timer = setInterval(() => {
    void sweep().catch(() => logOperationalEvent(app.log, "warn", "demo.sweep.failed", {}));
  }, 60_000);
  timer.unref();
  app.addHook("onClose", async () => clearInterval(timer));
}
