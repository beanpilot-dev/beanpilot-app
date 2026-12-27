import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import { config } from "../config.js";
import { requireAuth } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { getMcpConnection } from "../db/mcp-connections.js";
import { getPool } from "../db/pool.js";
import { closeMcpManagementPools, createOAuthClient, changeOAuthClient, consentContext, listOAuthClients, McpSetupError, setupDocumentationUrl } from "../services/mcp-oauth-management.js";
import { getOrCreateRequestId, logOperationalEvent } from "../lib/logging.js";
import { checkMcpConnection } from "../services/mcp-connections.js";

type Params = { id: string; clientId: string };
export async function registerMcpSetupRoutes(app: FastifyInstance, browserMutation: (request: FastifyRequest, reply: FastifyReply) => boolean,
  services: { createClient?: typeof createOAuthClient } = {}) {
  app.addHook("onClose", closeMcpManagementPools);
  const options = { preHandler: [requireAuth, rateLimit("auth")] };
  const run = async (request: FastifyRequest, reply: FastifyReply, action: () => Promise<unknown>) => {
    reply.header("Cache-Control", "no-store").header("Vary", "Cookie, Authorization");
    if (!config.mcpEnabled) return reply.code(404).send({ code: "MCP_DISABLED", detail: "MCP is disabled" });
    if (request.headers.authorization) return reply.code(401).send({ code: "BROWSER_SESSION_REQUIRED", detail: "Browser session required" });
    try { return await action(); }
    catch (error) {
      const requestId = getOrCreateRequestId(request, reply);
      if (error instanceof McpSetupError) return reply.code(error.status).send({ code: error.code, detail: "MCP setup could not be completed", request_id: requestId });
      logOperationalEvent(app.log, "error", "mcp.setup.failed", { request_id: requestId, reason: "setup_failed" });
      return reply.code(503).send({ code: "MCP_SETUP_FAILED", detail: "MCP setup is temporarily unavailable", request_id: requestId });
    }
  };
  app.get<{ Params: Params }>("/mcp/connections/:id/setup", options, async (request, reply) => run(request, reply, async () => {
    const row = await getMcpConnection(request.params.id, request.user!.id);
    if (!row) throw new McpSetupError(404, "CONNECTION_NOT_FOUND");
    const tokens = await getPool().query(`SELECT id,token_prefix,scopes,created_at,expires_at,revoked_at FROM mcp_developer_tokens WHERE connection_id=$1 ORDER BY created_at DESC LIMIT 100`, [row.id]);
    return { oauth_available: config.mcpOAuthEnabled && row.status === "active", documentation_url: config.standalone ? null : setupDocumentationUrl(),
      endpoint: row.resource, last_used_at: row.lastUsedAt?.toISOString() ?? null,
      clients: config.standalone ? [] : await listOAuthClients(row.id, request.user!.id), tokens: tokens.rows.map(token => ({ ...token,
        status: token.revoked_at ? "revoked" : new Date(token.expires_at) <= new Date() ? "expired" : "active" })) };
  }));
  app.post<{ Params: Params }>("/mcp/connections/:id/check", options, async (request, reply) => run(request, reply, async () => {
    if (!browserMutation(request, reply)) return;
    if (!await checkMcpConnection(request.params.id, request.user!.id, getOrCreateRequestId(request))) throw new McpSetupError(409, "CONNECTION_UNAVAILABLE");
    return { ready: true, oauth_available: config.mcpOAuthEnabled };
  }));
  if (config.standalone) return;
  app.post<{ Params: Params; Body: unknown }>("/mcp/connections/:id/oauth-clients", options, async (request, reply) => run(request, reply, async () => {
    if (!browserMutation(request, reply)) return;
    const result = await (services.createClient ?? createOAuthClient)(request.params.id, request.user!.id, fromNodeHeaders(request.headers), request.body);
    reply.code(201); return result;
  }));
  for (const action of ["rotate", "revoke"] as const) app.post<{ Params: Params }>(`/mcp/connections/:id/oauth-clients/:clientId/${action}`, options, async (request, reply) => run(request, reply, async () => {
    if (!browserMutation(request, reply)) return;
    return changeOAuthClient(request.params.id, request.user!.id, request.params.clientId, fromNodeHeaders(request.headers), action);
  }));
  app.post<{ Body: { oauth_query?: string } }>("/mcp/oauth/consent-context", options, async (request, reply) => run(request, reply, async () => {
    const origin = request.headers.origin;
    if (!origin || !config.browserOrigins.has(origin)) throw new McpSetupError(403, "UNTRUSTED_ORIGIN");
    return consentContext(request.user!.id, fromNodeHeaders(request.headers), request.body?.oauth_query ?? "");
  }));
}
