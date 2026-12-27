import { createHash } from "node:crypto";
import { asc, eq, sql, and, ne } from "drizzle-orm";
import { config } from "../config.js";
import { getDb } from "./drizzle.js";
import { getStandaloneOwner } from "./standalone.js";
import { users, workspaces, workspaceMembers } from "./schema.js";
import {
  assertValidTransition,
  GitHubIntegrationStatus,
  isGitHubIntegrationStatus,
} from "../services/github-state.js";

export type WorkspaceStorageKind = typeof workspaces.$inferSelect.storageKind;

export interface Workspace {
  storage_kind: WorkspaceStorageKind;
  id: string;
  name: string;
  integration_status: GitHubIntegrationStatus;
  integration_status_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

function rowToWorkspace(row: typeof workspaces.$inferSelect): Workspace {
  const status = String(row.integrationStatus);
  if (!isGitHubIntegrationStatus(status)) {
    throw new Error(`Unknown workspace integration status: ${status}`);
  }

  return {
    id: row.id,
    storage_kind: row.storageKind,
    name: row.name,
    integration_status: status,
    integration_status_reason: row.integrationStatusReason,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

export async function ensureDefaultWorkspace(
  userId: string,
  name: string,
  email: string,
  storageKind: WorkspaceStorageKind = "github",
): Promise<Workspace> {
  if (config.standalone || storageKind === "standalone") {
    throw new Error("Standalone workspaces require local initialization");
  }
  const db = getDb();
  const workspaceId = await defaultWorkspaceId(userId);
  const membershipId = await defaultMembershipId(userId);
  const workspaceName = `${name || email}'s Workspace`;

  await db
    .insert(workspaces)
    .values({
      id: workspaceId,
      name: workspaceName,
      storageKind,
      integrationStatus: storageKind === "ephemeral" ? "ready" : "not_connected",
    })
    .onConflictDoNothing({ target: workspaces.id });

  await db
    .insert(workspaceMembers)
    .values({ id: membershipId, workspaceId, userId, role: "owner" })
    .onConflictDoNothing();

  const workspace = await getOwnerWorkspace(userId);
  if (!workspace || workspace.id !== workspaceId || workspace.storage_kind !== storageKind) {
    throw new Error("Default workspace could not be created");
  }
  return workspace;
}

export async function getOwnerWorkspace(userId: string): Promise<Workspace | null> {
  if (config.standalone) {
    const owner = await getStandaloneOwner();
    return owner?.userId === userId ? rowToWorkspace(owner.workspace) : null;
  }
  const db = getDb();
  const rows = await db
    .select({ workspace: workspaces })
    .from(workspaces)
    .innerJoin(workspaceMembers, eq(workspaceMembers.workspaceId, workspaces.id))
    .where(and(eq(workspaceMembers.userId, userId), eq(workspaceMembers.role, "owner"),
      ne(workspaces.storageKind, "standalone")))
    .orderBy(asc(workspaceMembers.createdAt))
    .limit(1);
  return rows[0] ? rowToWorkspace(rows[0].workspace) : null;
}

export async function requireOwnerWorkspace(userId: string): Promise<Workspace> {
  const workspace = await getOwnerWorkspace(userId);
  if (!workspace) {
    if (config.standalone) throw new Error("Workspace owner membership not found");
    const db = getDb();
    const user = await db.query.users.findFirst({
      columns: { name: true, email: true },
      where: eq(users.id, userId),
    });
    if (!user) {
      throw new Error("Workspace owner membership not found");
    }
    return ensureDefaultWorkspace(userId, user.name, user.email);
  }
  return workspace;
}

export async function transitionWorkspaceIntegrationStatus(
  workspaceId: string,
  to: GitHubIntegrationStatus,
  reason?: string | null,
): Promise<Workspace> {
  const db = getDb();
  const row = await db.query.workspaces.findFirst({
    where: eq(workspaces.id, workspaceId),
  });
  if (!row) {
    throw new Error("Workspace not found");
  }

  const current = rowToWorkspace(row);
  assertValidTransition(current.integration_status, to);

  const result = await db
    .update(workspaces)
    .set({
      integrationStatus: to,
      integrationStatusReason: reason ?? null,
      updatedAt: sql`NOW()`,
    })
    .where(eq(workspaces.id, workspaceId))
    .returning();
  return rowToWorkspace(result[0]);
}

async function defaultWorkspaceId(userId: string): Promise<string> {
  return md5(`${userId}:default-workspace`);
}

async function defaultMembershipId(userId: string): Promise<string> {
  return md5(`${userId}:owner-membership`);
}

async function md5(value: string): Promise<string> {
  return createHash("md5").update(value).digest("hex");
}
