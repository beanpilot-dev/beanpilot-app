import { auth } from "../lib/auth.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { config } from "../config.js";
import { isLoopback, parseWebUrl } from "../lib/public-urls.js";
import { getPool } from "../db/pool.js";
import { getMcpConnection } from "../db/mcp-connections.js";
import { resolveMcpConnectionForUser } from "./mcp-connections.js";

export const MCP_OAUTH_SCOPES = ["openid", "profile", "email", "offline_access", "ledger:read", "ledger:propose"];
// Lock holders never borrow provider-query capacity, and contenders fail fast.
const connectionLocks = new pg.Pool({ connectionString: config.databaseUrl, max: 4, connectionTimeoutMillis: 3000, idleTimeoutMillis: 1000 });
const credentialLocks = new pg.Pool({ connectionString: config.databaseUrl, max: 4, connectionTimeoutMillis: 3000, idleTimeoutMillis: 1000 });
export async function closeMcpManagementPools() { await Promise.all([connectionLocks.end(), credentialLocks.end()]); }
export class McpSetupError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}
export interface ManagedOAuthClient {
  client_id: string; name: string; redirect_uris: string[]; scopes: string[];
  auth_method: string; status: "configured" | "authorized" | "revoked";
  created_at: string;
}

export function setupDocumentationUrl(): string | null {
  const url = parseWebUrl(config.mcpSetupDocsUrl);
  return url?.protocol === "https:" ? url.href : null;
}

export function validateOAuthSetup(body: unknown) {
  if (!body || typeof body !== "object") throw new McpSetupError(400, "INVALID_CLIENT_SETUP");
  const input = body as Record<string, unknown>;
  if (Object.keys(input).some(key => !["name", "redirect_uri", "access", "client_type"].includes(key))) throw new McpSetupError(400, "INVALID_CLIENT_SETUP");
  if (typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 120) throw new McpSetupError(400, "INVALID_CLIENT_NAME");
  if (!["read", "reviewed_write"].includes(String(input.access)) || !["cloud", "public"].includes(String(input.client_type))) throw new McpSetupError(400, "INVALID_CLIENT_SETUP");
  if (typeof input.redirect_uri !== "string" || input.redirect_uri.length > 2048 || /[*#]/.test(input.redirect_uri)) {
    throw new McpSetupError(400, "INVALID_CALLBACK_URL");
  }
  const callback = parseWebUrl(input.redirect_uri);
  if (!callback || (callback.protocol !== "https:" && !(input.client_type === "public" && isLoopback(callback)))) {
    throw new McpSetupError(400, "INVALID_CALLBACK_URL");
  }
  return { name: input.name.trim(), callback: input.redirect_uri, public: input.client_type === "public",
    scopes: input.access === "read" ? MCP_OAUTH_SCOPES.slice(0, 5) : MCP_OAUTH_SCOPES };
}

export async function listOAuthClients(connectionId: string, userId: string) {
  const connection = await getMcpConnection(connectionId, userId);
  if (!connection) throw new McpSetupError(404, "CONNECTION_NOT_FOUND");
  const result = await getPool().query(`SELECT c."clientId" AS client_id, c.name, c."redirectUris" AS redirect_uris,
    c.scopes, c."tokenEndpointAuthMethod" AS auth_method, c.disabled, c."createdAt" AS created_at,
    EXISTS(SELECT 1 FROM "oauthRefreshToken" t WHERE t."clientId"=c."clientId" AND t."userId"=$2 AND t.revoked IS NULL AND t."expiresAt">NOW()) AS authorized
    FROM "oauthClient" c JOIN "oauthClientResource" r ON r."clientId"=c."clientId"
    WHERE r."resourceId"=$1 AND c."userId"=$2 ORDER BY c."createdAt" DESC LIMIT 100`, [connection.resource, userId]);
  return result.rows.map(row => ({ client_id: String(row.client_id), name: String(row.name ?? "OAuth client"),
    redirect_uris: row.redirect_uris as string[], scopes: row.scopes as string[], auth_method: String(row.auth_method),
    status: row.disabled || connection.status !== "active" ? "revoked" : row.authorized ? "authorized" : "configured", created_at: new Date(row.created_at).toISOString() }));
}

async function lockedConnection<T>(connectionId: string, userId: string, action: (resource: string) => Promise<T>): Promise<T> {
  const client = await connectionLocks.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query("SELECT resource,status FROM mcp_connections WHERE id=$1 AND user_id=$2 FOR UPDATE NOWAIT", [connectionId, userId]);
    if (!result.rows[0] || result.rows[0].status !== "active") throw new McpSetupError(404, "CONNECTION_NOT_FOUND");
    const value = await action(String(result.rows[0].resource));
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK");
    if ((error as { code?: string }).code === "55P03") throw new McpSetupError(409, "CONNECTION_BUSY");
    throw error;
  }
  finally { client.release(); }
}

/** Serialize public token issuance with credential replacement across processes. */
export async function withOAuthClientLock<T>(clientId: string, action: () => Promise<T>): Promise<T> {
  const client = await credentialLocks.connect();
  try {
    await client.query("BEGIN");
    const lock = await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 8142)) AS acquired", [clientId]);
    if (!lock.rows[0].acquired) throw new McpSetupError(409, "CLIENT_BUSY");
    const result = await action();
    await client.query("COMMIT");
    return result;
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

export async function createOAuthClient(connectionId: string, userId: string, headers: Headers, body: unknown,
  verifyBinding: (id: string, owner: string, proposals: boolean) => Promise<boolean> = async (id, owner, proposals) => {
    const access = await resolveMcpConnectionForUser(id, owner, { accessMode: "read" });
    return Boolean(access && (!proposals || access.managementId));
  }) {
  const input = validateOAuthSetup(body);
  if (!config.mcpOAuthEnabled) throw new McpSetupError(409, "OAUTH_UNAVAILABLE");
  if (!await verifyBinding(connectionId, userId, input.scopes.includes("ledger:propose"))) throw new McpSetupError(409, "CONNECTION_UNAVAILABLE");
  return lockedConnection(connectionId, userId, async resource => {
    const count = await getPool().query('SELECT count(*)::int AS count FROM "oauthClient" c JOIN "oauthClientResource" r ON r."clientId"=c."clientId" WHERE r."resourceId"=$1 AND c."userId"=$2 AND c.disabled IS NOT TRUE', [resource, userId]);
    if (count.rows[0].count >= 10) throw new McpSetupError(409, "CLIENT_LIMIT_REACHED");
    // An HTTP-only connection may predate OAuth registration. Reconcile it here.
    const existing = await getPool().query('SELECT id FROM "oauthResource" WHERE identifier=$1', [resource]);
    const resourceBody = { name: "BeanPilot ledger connection", allowedScopes: MCP_OAUTH_SCOPES, accessTokenTtl: 900, refreshTokenTtl: 30 * 86400, disabled: false };
    if (existing.rowCount) await auth.api.adminUpdateOAuthResource({ headers, params: { identifier: resource }, body: resourceBody });
    else await auth.api.adminCreateOAuthResource({ headers, body: { identifier: resource, ...resourceBody } });
    const registered = await auth.api.adminCreateOAuthClient({ headers, body: {
      client_name: input.name, redirect_uris: [input.callback], scope: input.scopes.join(" "),
      application_type: input.public ? "native" : "web",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
      token_endpoint_auth_method: input.public ? "none" : "client_secret_post", require_pkce: true, skip_consent: false,
      metadata: { beanpilot_connection_id: connectionId, token_generation: randomUUID() },
    } });
    try {
      await auth.api.adminLinkClientResource({ headers, params: { identifier: resource, client_id: registered.client_id } });
    } catch (error) {
      // Fail closed even when cleanup cannot reach the provider delete endpoint.
      await getPool().query('UPDATE "oauthClient" SET disabled=true WHERE "clientId"=$1 AND "userId"=$2', [registered.client_id, userId]);
      throw error;
    }
    return { client_id: registered.client_id, client_secret: registered.client_secret ?? null, redirect_uri: input.callback,
      scopes: input.scopes, auth_method: input.public ? "none" : "client_secret_post" };
  });
}

export async function changeOAuthClient(connectionId: string, userId: string, clientId: string, headers: Headers, action: "rotate" | "revoke") {
  return lockedConnection(connectionId, userId, async resource => withOAuthClientLock(clientId, async () => {
    const client = await getPool().connect();
    try {
      await client.query("BEGIN");
      const found = await client.query(`SELECT c."tokenEndpointAuthMethod" AS method FROM "oauthClient" c
        JOIN "oauthClientResource" r ON r."clientId"=c."clientId" WHERE c."clientId"=$1 AND c."userId"=$2 AND r."resourceId"=$3 AND c.disabled IS NOT TRUE FOR UPDATE OF c`, [clientId, userId, resource]);
      if (!found.rowCount) throw new McpSetupError(404, "CLIENT_NOT_FOUND");
      if (action === "rotate" && found.rows[0].method === "none") throw new McpSetupError(400, "PUBLIC_CLIENT_HAS_NO_SECRET");
      // Invalidate old JWTs independently of the provider's stateless signature checks.
      await client.query(`UPDATE "oauthClient" SET disabled=true, metadata=COALESCE(metadata,'{}'::jsonb)||jsonb_build_object('token_generation',$2::text), "updatedAt"=NOW() WHERE "clientId"=$1`, [clientId, randomUUID()]);
      for (const table of ["oauthAccessToken", "oauthRefreshToken"]) await client.query(`UPDATE "${table}" SET revoked=NOW() WHERE "clientId"=$1 AND revoked IS NULL`, [clientId]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
    if (action === "revoke") return { revoked: true };
    const rotated = await auth.api.rotateClientSecret({ headers, body: { client_id: clientId } });
    await getPool().query(`UPDATE "oauthClient" SET disabled=false, "updatedAt"=NOW() WHERE "clientId"=$1`, [clientId]);
    return { client_id: clientId, client_secret: rotated.client_secret ?? null };
  }));
}

/** Called after cryptographic JWT verification, before exposing any MCP tool. */
export async function isOAuthClientActive(clientId: string, userId: string, resource: string, issuedAt: unknown, generation?: unknown): Promise<boolean> {
  const result = await getPool().query(`SELECT c.metadata FROM "oauthClient" c JOIN "oauthClientResource" r ON r."clientId"=c."clientId"
    WHERE c."clientId"=$1 AND c.disabled IS NOT TRUE AND r."resourceId"=$2 AND c."userId"=$3`, [clientId, resource, userId]);
  if (!result.rows[0]) return false;
  const currentGeneration = result.rows[0].metadata?.token_generation;
  if (typeof currentGeneration === "string") return generation === currentGeneration;
  const validAfter = Number(result.rows[0].metadata?.tokens_valid_after ?? 0);
  return typeof issuedAt === "number" && issuedAt >= validAfter;
}

export async function consentContext(userId: string, headers: Headers, query: string) {
  if (!query || query.length > 8192) throw new McpSetupError(400, "INVALID_AUTHORIZATION");
  const params = new URLSearchParams(query);
  // This provider endpoint verifies the original signed oauth_query via its hook.
  await auth.api.getOAuthClientPublicPrelogin({ headers, body: { client_id: params.get("client_id") ?? "", oauth_query: query } });
  const clientId = params.get("client_id");
  const resources = params.getAll("resource");
  if (!clientId || resources.length !== 1) throw new McpSetupError(400, "INVALID_AUTHORIZATION");
  const result = await getPool().query(`SELECT c.name AS client_name,c.scopes,c."redirectUris" AS redirect_uris,m.label,m.branch,m.resource,g.full_name AS repository_name
    FROM "oauthClient" c JOIN "oauthClientResource" r ON r."clientId"=c."clientId"
    JOIN mcp_connections m ON m.resource=r."resourceId" JOIN github_repositories g ON g.id=m.repository_id
    WHERE c."clientId"=$1 AND c.disabled IS NOT TRUE AND m.user_id=$2 AND m.status='active' AND m.resource=$3`, [clientId, userId, resources[0]]);
  const row = result.rows[0];
  const scopes = (params.get("scope") ?? "").split(" ").filter(Boolean);
  if (!row || !row.redirect_uris.includes(params.get("redirect_uri")) || scopes.some(scope => !row.scopes.includes(scope))) throw new McpSetupError(400, "INVALID_AUTHORIZATION");
  return { client_name: row.client_name, connection_name: row.label, branch: row.branch, repository_name: row.repository_name, scopes };
}
