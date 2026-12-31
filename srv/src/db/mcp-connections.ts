import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, gt, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { config } from "../config.js";
import { sameBinding, validLedgerScopes, type DeploymentBinding } from "../services/standalone-runtime.js";
import { getDb } from "./drizzle.js";
import { mcpConnections, mcpDeveloperTokens, standaloneBindings } from "./schema.js";
import { currentHostedLedger } from "./hosted-ledger.js";
import { getStandaloneOwner } from "./standalone.js";
import { invalidateStandaloneProposals, retireTokenPreviews } from "./standalone-proposals.js";

export type McpConnectionRow = typeof mcpConnections.$inferSelect;
type ConnectionTransaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];
export class McpConnectionUnavailable extends Error {}

function currentSource() {
  return config.standalone ? isNotNull(mcpConnections.standaloneSourceId) : isNotNull(mcpConnections.repositoryId);
}

function connectionFilter(id: string, userId?: string) {
  return and(currentSource(), eq(mcpConnections.id, id), userId === undefined ? undefined : eq(mcpConnections.userId, userId));
}

async function lockConnectionRows(tx: ConnectionTransaction, where: SQL | undefined): Promise<void> {
  await tx.select({ id: mcpConnections.id }).from(mcpConnections).where(where).for("update", { noWait: true });
}

export function isMcpConnectionBusy(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    const candidate = current as { code?: string; cause?: unknown };
    if (candidate.code === "55P03") return true;
    current = candidate.cause;
  }
  return false;
}

export async function listMcpConnections(userId: string): Promise<McpConnectionRow[]> {
  return getDb().select().from(mcpConnections).where(and(currentSource(), eq(mcpConnections.userId, userId)))
    .orderBy(desc(mcpConnections.createdAt));
}

export async function getMcpConnection(id: string, userId?: string): Promise<McpConnectionRow | null> {
  return (await getDb().select().from(mcpConnections).where(connectionFilter(id, userId)).limit(1))[0] ?? null;
}

interface NewHostedConnection {
  id?: string;
  userId: string; workspaceId: string; repositoryId: string; branch: string;
  configRevision: string; resource: string; label?: string | null;
}

// Keep GitHub I/O outside the lock and check the same source again at insert.
export async function createBoundHostedMcpConnection(input: NewHostedConnection, expectedDefaultBranch: string) {
  return getDb().transaction(async tx => {
    const current = await currentHostedLedger(input, tx);
    if (!current || current.repositoryId !== input.repositoryId || current.readRevision !== input.configRevision
      || current.branch !== expectedDefaultBranch) throw new McpConnectionUnavailable();
    return createMcpConnection(input, tx);
  });
}

export async function createMcpConnection(input: NewHostedConnection, db: Pick<ConnectionTransaction, "insert"> = getDb()): Promise<McpConnectionRow> {
  if (config.standalone) throw new Error("Hosted connection unavailable");
  const { id, ...values } = input;
  const [row] = await db.insert(mcpConnections).values({ id: id ?? uuid(), ...values }).returning();
  return row;
}

export async function createStandaloneMcpConnection(input: {
  id: string; resource: string; label: string; workspaceId: string;
  session: { id: string; userId: string }; binding: DeploymentBinding;
}): Promise<McpConnectionRow | null> {
  if (!config.standalone) return null;
  return getDb().transaction(async tx => {
    // Preflight may have outlived the owner's session or a local rebind.
    await tx.select({ id: standaloneBindings.workspaceId }).from(standaloneBindings)
      .where(eq(standaloneBindings.workspaceId, input.workspaceId)).for("key share");
    const owner = await getStandaloneOwner({ db: tx, session: input.session });
    if (!owner || owner.workspace.id !== input.workspaceId || !sameBinding(owner.binding, input.binding)) return null;
    const [row] = await tx.insert(mcpConnections).values({
      id: input.id, resource: input.resource, label: input.label, userId: owner.userId,
      workspaceId: owner.workspace.id, standaloneSourceId: owner.binding.source_id,
      branch: owner.binding.branch, configRevision: owner.binding.config_version,
    }).returning();
    return row;
  });
}

export async function renameMcpConnection(id: string, userId: string, label: string): Promise<McpConnectionRow | null> {
  return getDb().transaction(async tx => {
    const where = connectionFilter(id, userId);
    await lockConnectionRows(tx, where);
    const [row] = await tx.update(mcpConnections).set({ label, updatedAt: new Date() }).where(where).returning();
    return row ?? null;
  });
}

export async function revokeMcpConnection(id: string, userId?: string, remove = false): Promise<boolean> {
  const where = connectionFilter(id, userId);
  const rows = await getDb().transaction(async (tx) => {
    await lockConnectionRows(tx, where);
    const revoked = await tx.update(mcpConnections).set({ status: "revoked", revokedAt: new Date(), updatedAt: new Date() }).where(where).returning({ id: mcpConnections.id, resource: mcpConnections.resource });
    const ids = revoked.map(row => row.id);
    await revokeDeveloperTokensForConnections(tx, ids);
    if (config.standalone && ids.length) await invalidateStandaloneProposals(tx, ids);
    if (!config.standalone) await disableMcpOAuthResources(tx, revoked.map((row) => row.resource));
    if (remove && revoked.length) await tx.delete(mcpConnections).where(where);
    return revoked;
  });
  return rows.length > 0;
}

/** Called by verified GitHub installation/repository webhook handlers. */
export async function revokeMcpConnectionsForRepository(repositoryId: string): Promise<number> {
  const rows = await getDb().transaction(async (tx) => {
    await lockConnectionRows(tx, and(eq(mcpConnections.repositoryId, repositoryId), eq(mcpConnections.status, "active")));
    const revoked = await tx.update(mcpConnections)
      .set({ status: "revoked", revokedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(mcpConnections.repositoryId, repositoryId), eq(mcpConnections.status, "active")))
      .returning({ id: mcpConnections.id, resource: mcpConnections.resource });
    await revokeDeveloperTokensForConnections(tx, revoked.map((row) => row.id));
    await disableMcpOAuthResources(tx, revoked.map((row) => row.resource));
    return revoked;
  });
  return rows.length;
}

export async function revokeMcpConnectionsForWorkspace(workspaceId: string): Promise<number> {
  const where = and(eq(mcpConnections.workspaceId, workspaceId), isNotNull(mcpConnections.repositoryId),
    eq(mcpConnections.status, "active"));
  const rows = await getDb().transaction(async (tx) => {
    await lockConnectionRows(tx, where);
    const revoked = await tx.update(mcpConnections)
      .set({ status: "revoked", revokedAt: new Date(), updatedAt: new Date() })
      .where(where)
      .returning({ id: mcpConnections.id, resource: mcpConnections.resource });
    await revokeDeveloperTokensForConnections(tx, revoked.map((row) => row.id));
    await disableMcpOAuthResources(tx, revoked.map((row) => row.resource));
    return revoked;
  });
  return rows.length;
}

/** A GitHub reset must never revoke a standalone connection. */
export async function revokeMcpConnectionsForWorkspaceInTransaction(
  tx: Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0],
  workspaceId: string, options: { wait?: boolean } = {},
): Promise<number> {
  const where = and(eq(mcpConnections.workspaceId, workspaceId), isNotNull(mcpConnections.repositoryId));
  // Browser actions may return busy. Remote revocation must survive a
  // concurrent credential rotation on one of the affected connections.
  const connections = await tx.select({ id: mcpConnections.id, resource: mcpConnections.resource, status: mcpConnections.status })
    .from(mcpConnections).where(where).orderBy(mcpConnections.id).for("update", options.wait ? {} : { noWait: true });
  if (connections.length === 0) return 0;
  await tx.update(mcpConnections)
    .set({ status: "revoked", revokedAt: sql`COALESCE(${mcpConnections.revokedAt}, NOW())`, updatedAt: new Date() })
    .where(inArray(mcpConnections.id, connections.map((row) => row.id)));
  await revokeDeveloperTokensForConnections(tx, connections.map((row) => row.id));
  await disableMcpOAuthResources(tx, connections.map((row) => row.resource));
  return connections.filter((connection) => connection.status === "active").length;
}

/**
 * Revoke already-issued OAuth credentials when a repository binding is
 * revoked. The MCP resolver checks the connection row on every request, but
 * disabling the RFC 8707 resource and marking token families revoked also
 * closes the authorization-server path and prevents refresh resurrection.
 */
async function disableMcpOAuthResources(
  tx: Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0],
  resources: string[],
): Promise<void> {
  if (resources.length === 0) return;
  const resourceValues = sql.join(resources.map((resource) => sql`${resource}`), sql`, `);
  await tx.execute(sql`UPDATE "oauthResource"
    SET "disabled" = TRUE, "updatedAt" = NOW()
    WHERE "identifier" = ANY(ARRAY[${resourceValues}]::text[])`);
  await tx.execute(sql`UPDATE "oauthRefreshToken"
    SET "revoked" = NOW()
    WHERE "revoked" IS NULL AND to_jsonb("resources") ?| ARRAY[${resourceValues}]::text[]`);
  await tx.execute(sql`UPDATE "oauthAccessToken"
    SET "revoked" = NOW()
    WHERE "revoked" IS NULL AND to_jsonb("resources") ?| ARRAY[${resourceValues}]::text[]`);
}

async function revokeDeveloperTokensForConnections(
  tx: Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0],
  connectionIds: string[],
): Promise<void> {
  if (connectionIds.length === 0) return;
  await tx.update(mcpDeveloperTokens)
    .set({ revokedAt: new Date() })
    .where(and(inArray(mcpDeveloperTokens.connectionId, connectionIds), isNull(mcpDeveloperTokens.revokedAt)));
}

export async function touchMcpConnection(id: string): Promise<void> {
  try {
    await getDb().transaction(async tx => {
      await lockConnectionRows(tx, eq(mcpConnections.id, id));
      await tx.update(mcpConnections).set({ lastUsedAt: new Date(), updatedAt: new Date() }).where(eq(mcpConnections.id, id));
    });
  } catch (error) { if (!isMcpConnectionBusy(error)) throw error; }
}

export function hashMcpToken(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export async function issueMcpDeveloperToken(
  connectionId: string, scopes: string[], expiresAt: Date, session?: { id: string; userId: string },
): Promise<{ id: string; token: string; expiresAt: Date; scopes: string[] }> {
  if (config.standalone && !validLedgerScopes(scopes)) {
    throw new Error("Unsupported developer token scope");
  }
  const token = `bp_dev_${randomBytes(32).toString("base64url")}`;
  const id = uuid();
  await getDb().transaction(async tx => {
    const where = connectionFilter(connectionId, config.standalone ? session?.userId : undefined);
    await lockConnectionRows(tx, where);
    // Preflight is asynchronous. A logout or local rebind during that request
    // must not produce a long-lived bearer credential from the old session.
    if (config.standalone && (!session || !await getStandaloneOwner({ db: tx, session }))) {
      throw new McpConnectionUnavailable("Owner session unavailable");
    }
    const [connection] = await tx.select({ status: mcpConnections.status, revokedAt: mcpConnections.revokedAt })
      .from(mcpConnections).where(where);
    if (connection?.status !== "active" || connection.revokedAt) throw new McpConnectionUnavailable("Connection is unavailable");
    await tx.insert(mcpDeveloperTokens).values({
      id, connectionId, tokenHash: hashMcpToken(token), tokenPrefix: token.slice(0, 16), scopes, expiresAt,
    });
  });
  return { id, token, expiresAt, scopes };
}

export async function revokeMcpDeveloperToken(id: string, connectionId: string): Promise<boolean> {
  const rows = await getDb().update(mcpDeveloperTokens).set({ revokedAt: new Date() }).where(and(eq(mcpDeveloperTokens.id, id), eq(mcpDeveloperTokens.connectionId, connectionId), isNull(mcpDeveloperTokens.revokedAt))).returning({ id: mcpDeveloperTokens.id });
  if (rows.length) await retireTokenPreviews(id);
  return rows.length > 0;
}

/** Check the token and its active connection in one PostgreSQL snapshot. */
export async function getMcpDeveloperPrincipal(token: string) {
  const [principal] = await getDb().select({
    connectionId: mcpConnections.id, userId: mcpConnections.userId, scopes: mcpDeveloperTokens.scopes,
    tokenId: mcpDeveloperTokens.id, expiresAt: mcpDeveloperTokens.expiresAt,
  }).from(mcpDeveloperTokens)
    .innerJoin(mcpConnections, eq(mcpDeveloperTokens.connectionId, mcpConnections.id))
    .where(and(
      eq(mcpDeveloperTokens.tokenHash, hashMcpToken(token)), isNull(mcpDeveloperTokens.revokedAt),
      gt(mcpDeveloperTokens.expiresAt, sql`NOW()`), currentSource(),
      eq(mcpConnections.status, "active"), isNull(mcpConnections.revokedAt),
    )).limit(1);
  return principal ?? null;
}

export async function findMcpDeveloperToken(token: string): Promise<(typeof mcpDeveloperTokens.$inferSelect) | null> {
  const [row] = await getDb().select().from(mcpDeveloperTokens).where(eq(mcpDeveloperTokens.tokenHash, hashMcpToken(token))).limit(1);
  if (!row || row.revokedAt || row.expiresAt <= new Date()) return null;
  return row;
}
