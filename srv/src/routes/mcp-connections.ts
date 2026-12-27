import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import { z } from "zod";
import { auth } from "../lib/auth.js";
import { browserCsrfToken, browserMutationError } from "../lib/mcp-browser.js";
import { config } from "../config.js";
import { requireAuth } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rate-limit.js";
import {
  createMcpConnection, createStandaloneMcpConnection, getMcpConnection, issueMcpDeveloperToken, listMcpConnections,
  revokeMcpConnection, revokeMcpDeveloperToken, renameMcpConnection,
  isMcpConnectionBusy, McpConnectionUnavailable,
} from "../db/mcp-connections.js";
import { getMcpRepoToken, validateMcpBranch } from "../services/github.js";
import { getOrCreateRequestId, logOperationalEvent, requestLogContext } from "../lib/logging.js";
import { handleMcpRequest } from "../services/mcp-gateway.js";
import { checkMcpConnection, resolveHostedMcpTarget } from "../services/mcp-connections.js";
import { hostedMcpProposalsAvailable } from "../services/mcp-proposals.js";
import { inspectStandaloneLedger, mcpReadTools, readScopes, proposalScopes, standaloneTools, validStandaloneScopes } from "../services/standalone-runtime.js";
import { recordWorkspaceActivity } from "../db/workspace-activity.js";
import { registerMcpSetupRoutes } from "./mcp-setup.js";

const hostedScopes = ["ledger:read", "ledger:propose", "ledger:execute"];
const standaloneLabel = z.strictObject({ label: z.string() });
const standaloneToken = z.strictObject({
  scopes: z.array(z.string()).refine(validStandaloneScopes).optional(),
  expires_in_days: z.number().optional(),
});

export function connectionLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const label = value.trim();
  return label.length > 0 && label.length <= 120 ? label : null;
}

function checkBrowserMutation(request: FastifyRequest, reply: FastifyReply): boolean {
  const detail = browserMutationError(request);
  if (!detail) return true;
  reply.code(403).send({ detail });
  return false;
}

function endpointFor(id: string): string {
  return `${config.mcpPublicBaseUrl.replace(/\/$/, "")}/c/${id}`;
}

function rowView(row: Awaited<ReturnType<typeof getMcpConnection>>) {
  if (!row) return null;
  return {
    id: row.id, label: row.label, status: row.status, branch: row.branch,
    repository_id: row.repositoryId, resource: row.resource, endpoint: endpointFor(row.id),
    ...(row.standaloneSourceId && { binding: {
      source_id: row.standaloneSourceId, branch: row.branch, config_version: row.configRevision,
    } }),
    created_at: row.createdAt.toISOString(), revoked_at: row.revokedAt?.toISOString() ?? null,
  };
}

export default async function mcpConnectionRoutes(app: FastifyInstance): Promise<void> {
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (config.standalone && request.headers.authorization && request.routeOptions.url !== "/mcp/c/:id") {
      return reply.code(401).send({ detail: "Browser session required" });
    }
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof McpConnectionUnavailable) return reply.code(409).send({ detail: "Connection unavailable" });
    if (isMcpConnectionBusy(error)) return reply.code(409).header("Retry-After", "1").send({ code: "CONNECTION_BUSY", detail: "Connection is being updated; retry shortly" });
    throw error;
  });
  await registerMcpSetupRoutes(app, checkBrowserMutation);
  app.get("/mcp/ledger", { preHandler: [requireAuth, rateLimit("cacheWarmup")] }, async (request, reply) => {
    if (!config.mcpEnabled) return reply.code(404).send({ detail: "MCP is disabled" });
    const requestId = getOrCreateRequestId(request, reply);
    if (config.standalone) {
      const owner = request.standaloneOwner!;
      const check = await inspectStandaloneLedger(owner.userId, requestId, owner.binding);
      return {
        status: check.status, binding: owner.binding, request_id: requestId,
        capabilities: {
          developer_token: check.status === "ready", oauth: false,
          scopes: check.status !== "ready" ? [] : check.proposals ? proposalScopes : readScopes,
          tools: check.status === "ready" ? standaloneTools(check.operations, check.proposals, check.guide) : [],
        },
      };
    }
    const target = await resolveHostedMcpTarget(request.user!.id, { requestId, logger: request.log });
    const ready = !!target && !!config.ledgerRuntimeSecret.trim();
    const proposals = ready && hostedMcpProposalsAvailable();
    const tools: string[] = ready ? Object.values(mcpReadTools) : [];
    if (proposals) tools.push("prepare_change_set", "prepare_guide_change", "proposal_get", "proposal_apply", "operation_get");
    return {
      status: ready ? "ready" : "unavailable", request_id: requestId,
      binding: target && {
        source_id: target.linked.repository.id, branch: target.linked.repository.default_branch || "main",
        config_version: target.revision,
      },
      capabilities: {
        developer_token: ready, oauth: ready && config.mcpOAuthEnabled,
        scopes: !ready ? [] : proposals ? hostedScopes : readScopes, tools,
      },
    };
  });
  app.get<{ Params: { "*": string } }>("/.well-known/oauth-protected-resource/*", async (request, reply) => {
    if (!config.mcpEnabled || !config.mcpOAuthEnabled) return reply.code(404).send({ detail: "OAuth metadata is unavailable" });
    const basePath = new URL(config.mcpPublicBaseUrl).pathname.replace(/^\//, "").replace(/\/$/, "");
    const suffix = request.params["*"].replace(/\/$/, "");
    if (suffix === basePath) {
      return {
        resource: config.mcpPublicBaseUrl,
        authorization_servers: [new URL("/api/auth", config.betterAuthUrl).toString().replace(/\/$/, "")],
        scopes_supported: ["ledger:read", "ledger:propose", "ledger:execute"],
        bearer_methods_supported: ["header"],
      };
    }
    const prefix = `${basePath}/c/`;
    if (!suffix.startsWith(prefix)) return reply.code(404).send({ detail: "Resource metadata not found" });
    const connection = await getMcpConnection(suffix.slice(prefix.length));
    if (!connection || connection.status !== "active") return reply.code(404).send({ detail: "Connection not found" });
    return {
      resource: connection.resource,
      authorization_servers: [new URL("/api/auth", config.betterAuthUrl).toString().replace(/\/$/, "")],
      scopes_supported: ["ledger:read", "ledger:propose", "ledger:execute"],
      bearer_methods_supported: ["header"],
    };
  });

  app.get("/mcp/.well-known/oauth-protected-resource", async (_request, reply) => {
    if (!config.mcpEnabled || !config.mcpOAuthEnabled) return reply.code(404).send({ detail: "OAuth metadata is unavailable" });
    return {
      resource: config.mcpPublicBaseUrl,
      authorization_servers: [new URL("/api/auth", config.betterAuthUrl).toString().replace(/\/$/, "")],
      scopes_supported: ["ledger:read", "ledger:propose", "ledger:execute"],
      bearer_methods_supported: ["header"],
    };
  });

  app.get<{ Params: { id: string } }>("/mcp/c/:id/.well-known/oauth-protected-resource", async (request, reply) => {
    if (!config.mcpEnabled || !config.mcpOAuthEnabled) return reply.code(404).send({ detail: "OAuth metadata is unavailable" });
    const connection = await getMcpConnection(request.params.id);
    if (!connection || connection.status !== "active") return reply.code(404).send({ detail: "Connection not found" });
    return {
      resource: connection.resource,
      authorization_servers: [new URL("/api/auth", config.betterAuthUrl).toString().replace(/\/$/, "")],
      scopes_supported: ["ledger:read", "ledger:propose", "ledger:execute"],
      bearer_methods_supported: ["header"],
    };
  });

  // RFC 9728 path-aware discovery inserts /.well-known/oauth-protected-resource
  // before the resource path. Keep both the direct and reverse-proxy forms so
  // clients can discover metadata when /api is stripped by the frontend proxy.
  app.get<{ Params: { id: string } }>("/mcp/.well-known/oauth-protected-resource/c/:id", async (request, reply) => {
    if (!config.mcpEnabled || !config.mcpOAuthEnabled) return reply.code(404).send({ detail: "OAuth metadata is unavailable" });
    const connection = await getMcpConnection(request.params.id);
    if (!connection || connection.status !== "active") return reply.code(404).send({ detail: "Connection not found" });
    return {
      resource: connection.resource,
      authorization_servers: [new URL("/api/auth", config.betterAuthUrl).toString().replace(/\/$/, "")],
      scopes_supported: ["ledger:read", "ledger:propose", "ledger:execute"],
      bearer_methods_supported: ["header"],
    };
  });

  app.get("/mcp/connections", { preHandler: requireAuth }, async (request, reply) => {
    if (!config.mcpEnabled) return reply.code(404).send({ detail: "MCP is disabled" });
    const token = browserCsrfToken(request, reply);
    return { csrf_token: token, connections: (await listMcpConnections(request.user!.id)).map(rowView) };
  });

  app.post<{ Body: { branch?: string; repository_id?: string; label?: string } }>("/mcp/connections", { preHandler: requireAuth }, async (request, reply) => {
    if (!config.mcpEnabled) return reply.code(404).send({ detail: "MCP is disabled" });
    if (!checkBrowserMutation(request, reply)) return;
    const label = connectionLabel(request.body?.label);
    if (!label) return reply.code(400).send({ detail: "Connection name must contain 1 to 120 characters" });
    const requestId = getOrCreateRequestId(request, reply);
    const rowId = randomUUID();
    if (config.standalone) {
      if (!standaloneLabel.safeParse(request.body).success) return reply.code(400).send({ detail: "Only a connection name is accepted" });
      const owner = request.standaloneOwner!;
      const check = await inspectStandaloneLedger(owner.userId, requestId, owner.binding);
      if (check.status !== "ready") return reply.code(409).send({ detail: "Ledger unavailable", code: check.status, request_id: requestId });
      const row = await createStandaloneMcpConnection({
        id: rowId, resource: endpointFor(rowId), label, workspaceId: owner.workspace.id,
        session: request.session!, binding: owner.binding,
      });
      if (!row) return reply.code(409).send({ detail: "Ledger binding changed", request_id: requestId });
      logOperationalEvent(request.log, "info", "mcp.connection.created", {
        request_id: requestId, user_id: owner.userId, workspace_id: owner.workspace.id, connection_id: row.id,
      });
      return reply.code(201).send({ connection: rowView(row) });
    }
    const target = await resolveHostedMcpTarget(request.user!.id, { requestId, logger: request.log });
    if (!target) return reply.code(409).send({ detail: "GitHub and ledger setup must be verified before creating a connection." });
    const { workspace, linked, revision } = target;
    if (request.body?.repository_id && request.body.repository_id !== linked.repository.id) return reply.code(400).send({ detail: "Repository is not enabled for this workspace" });
    const branch = request.body?.branch?.trim() || linked.repository.default_branch || "main";
    const token = await getMcpRepoToken({ workspaceId: workspace.id, installationId: linked.installation.installation_id, repositoryId: linked.repository.repo_id, accessMode: "read" });
    if (!await validateMcpBranch({ fullName: linked.repository.full_name, branch, token })) return reply.code(400).send({ detail: "Branch does not exist" });
    // Every immutable connection endpoint is its own canonical OAuth resource.
    // Client links and token audiences use this endpoint; a token for the
    // server-wide base resource does not authorize a particular connection.
    const row = await createMcpConnection({ id: rowId, userId: request.user!.id, workspaceId: workspace.id, repositoryId: linked.repository.id, branch, configRevision: revision, resource: endpointFor(rowId), label });
    if (config.mcpOAuthEnabled) {
      const oauthResourceBody = {
        name: `BeanPilot ${linked.repository.full_name}:${branch}`,
        allowedScopes: ["openid", "profile", "email", "offline_access", "ledger:read", "ledger:propose", "ledger:execute"],
        accessTokenTtl: 15 * 60,
        refreshTokenTtl: 30 * 24 * 60 * 60,
      };
      try {
        await auth.api.adminCreateOAuthResource({ headers: fromNodeHeaders(request.headers) as Headers, body: {
          identifier: row.resource,
          ...oauthResourceBody,
        } });
      } catch {
        // A retried create (or a row from an earlier deployment) may already
        // have the resource identifier. Upgrade it idempotently so existing
        // connections gain the protocol scopes required for refresh rotation.
        try {
          await auth.api.adminUpdateOAuthResource({ headers: fromNodeHeaders(request.headers) as Headers, params: { identifier: row.resource }, body: oauthResourceBody });
        } catch {
          await revokeMcpConnection(row.id);
          return reply.code(503).send({ detail: "OAuth resource registration is unavailable" });
        }
      }
    }
    logOperationalEvent(app.log, "info", "mcp.connection.created", { ...requestLogContext(request, getOrCreateRequestId(request)), user_id: request.user!.id, workspace_id: workspace.id, connection_id: row.id, repository_id: linked.repository.repo_id });
    try {
      await recordWorkspaceActivity({
        eventKey: `mcp.connection.created:${row.id}`,
        userId: request.user!.id,
        workspaceId: workspace.id,
        type: "mcp_connection",
        outcome: "connected",
        requestId: getOrCreateRequestId(request),
        referenceId: row.id,
      });
    } catch {
      logOperationalEvent(app.log, "warn", "workspace.activity.record_failed", {
        ...requestLogContext(request, getOrCreateRequestId(request)),
        user_id: request.user!.id,
        workspace_id: workspace.id,
        activity_type: "mcp_connection",
      });
    }
    return reply.code(201).send({ connection: rowView(row) });
  });

  app.patch<{ Params: { id: string }; Body: { label?: unknown } }>("/mcp/connections/:id", { preHandler: requireAuth }, async (request, reply) => {
    if (!config.mcpEnabled) return reply.code(404).send({ detail: "MCP is disabled" });
    if (!checkBrowserMutation(request, reply)) return;
    const label = connectionLabel(request.body?.label);
    if (!label || (config.standalone && !standaloneLabel.safeParse(request.body).success)) return reply.code(400).send({ detail: "Connection name must contain 1 to 120 characters" });
    const row = await renameMcpConnection(request.params.id, request.user!.id, label);
    if (!row) return reply.code(404).send({ detail: "Connection not found" });
    logOperationalEvent(request.log, "info", "mcp.connection.renamed", { ...requestLogContext(request, getOrCreateRequestId(request)), user_id: request.user!.id, connection_id: row.id });
    return { connection: rowView(row) };
  });

  app.delete<{ Params: { id: string } }>("/mcp/connections/:id", { preHandler: requireAuth }, async (request, reply) => {
    if (!config.mcpEnabled) return reply.code(404).send({ detail: "MCP is disabled" });
    if (!checkBrowserMutation(request, reply)) return;
    if (!await revokeMcpConnection(request.params.id, request.user!.id, true)) return reply.code(404).send({ detail: "Connection not found" });
    logOperationalEvent(request.log, "info", "mcp.connection.deleted", { ...requestLogContext(request, getOrCreateRequestId(request)), user_id: request.user!.id, connection_id: request.params.id });
    return { deleted: true };
  });

  app.post<{ Params: { id: string } }>("/mcp/connections/:id/revoke", { preHandler: requireAuth }, async (request, reply) => {
    if (!config.mcpEnabled) return reply.code(404).send({ detail: "MCP is disabled" });
    if (!checkBrowserMutation(request, reply)) return;
    const connection = await getMcpConnection(request.params.id, request.user!.id);
    if (!connection || !await revokeMcpConnection(request.params.id, request.user!.id)) return reply.code(404).send({ detail: "Connection not found" });
    if (config.standalone) {
      logOperationalEvent(request.log, "info", "mcp.connection.revoked", {
        request_id: getOrCreateRequestId(request), user_id: request.user!.id, connection_id: connection.id,
      });
      return { revoked: true };
    }
    try {
      await recordWorkspaceActivity({
        eventKey: `mcp.connection.revoked:${connection.id}`,
        userId: request.user!.id,
        workspaceId: connection.workspaceId,
        type: "mcp_connection",
        outcome: "revoked",
        requestId: getOrCreateRequestId(request),
        referenceId: connection.id,
      });
    } catch {
      logOperationalEvent(app.log, "warn", "workspace.activity.record_failed", {
        ...requestLogContext(request, getOrCreateRequestId(request)),
        user_id: request.user!.id,
        workspace_id: connection.workspaceId,
        activity_type: "mcp_connection",
      });
    }
    return { revoked: true };
  });

  app.post<{ Params: { id: string }; Body: { scopes?: string[]; expires_in_days?: number } }>("/mcp/connections/:id/developer-token", { preHandler: requireAuth }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!config.mcpEnabled) return reply.code(404).send({ detail: "MCP is disabled" });
    if (!checkBrowserMutation(request, reply)) return;
    const connection = await getMcpConnection(request.params.id, request.user!.id);
    if (!connection || connection.status !== "active") return reply.code(404).send({ detail: "Connection not found" });
    if (config.standalone && !standaloneToken.safeParse(request.body ?? {}).success) {
      return reply.code(400).send({ detail: "Request ledger:read, optionally followed by ledger:propose" });
    }
    const allowedScopes = config.standalone ? proposalScopes : hostedScopes;
    const scopes = request.body?.scopes ?? (config.standalone ? readScopes : hostedScopes);
    if (!Array.isArray(scopes) || scopes.length === 0 || scopes.length > 3 || scopes.some((scope) => !allowedScopes.includes(scope))) return reply.code(400).send({ detail: "Unsupported developer token scope" });
    const days = request.body?.expires_in_days ?? 90;
    if (![7, 30, 90].includes(days)) return reply.code(400).send({ detail: "Unsupported token lifetime" });
    // Apply the same live workspace, repository and ledger-binding gate used
    // when a bearer token is consumed. A stale active row alone is insufficient.
    const requestId = getOrCreateRequestId(request, reply);
    if (!await checkMcpConnection(connection.id, request.user!.id, requestId, scopes.includes("ledger:propose"))) {
      return reply.code(409).send({ detail: "Connection is unavailable until ledger access is verified", request_id: requestId });
    }
    const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    const issued = await issueMcpDeveloperToken(connection.id, scopes, expiresAt, request.session);
    return reply.code(201).send({ id: issued.id, token: issued.token, scopes: issued.scopes, expires_at: issued.expiresAt.toISOString() });
  });

  app.post<{ Params: { id: string; tokenId: string } }>("/mcp/connections/:id/developer-token/:tokenId/revoke", { preHandler: requireAuth }, async (request, reply) => {
    if (!config.mcpEnabled) return reply.code(404).send({ detail: "MCP is disabled" });
    if (!checkBrowserMutation(request, reply)) return;
    const connection = await getMcpConnection(request.params.id, request.user!.id);
    if (!connection || !await revokeMcpDeveloperToken(request.params.tokenId, connection.id)) return reply.code(404).send({ detail: "Developer token not found" });
    return { revoked: true };
  });

  app.post<{ Params: { id: string } }>("/mcp/c/:id", async (request, reply) => {
    await handleMcpRequest(request, reply, request.params.id);
  });
  app.get<{ Params: { id: string } }>("/mcp/c/:id", async (_request, reply) => reply.code(405).header("Allow", "POST").send({ detail: "MCP requires POST" }));
  app.delete<{ Params: { id: string } }>("/mcp/c/:id", async (_request, reply) => reply.code(405).header("Allow", "POST").send({ detail: "MCP is stateless" }));
}
