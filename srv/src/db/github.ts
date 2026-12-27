import { and, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { getDb } from "./drizzle.js";
import { revokeMcpConnectionsForRepository, revokeMcpConnectionsForWorkspace, revokeMcpConnectionsForWorkspaceInTransaction } from "./mcp-connections.js";
import {
  githubIdentities,
  githubInstallations,
  githubRepositories,
  onboardingSessions,
  workspaces,
  workspaceLedgerConfigs,
} from "./schema.js";
import { assertValidTransition, isGitHubIntegrationStatus } from "../services/github-state.js";

export interface OnboardingSession {
  id: string;
  workspace_id: string;
  user_id: string;
  state: string;
  status: "installing" | "consumed" | "expired" | "failed";
  expires_at: Date;
  consumed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface GitHubInstallation {
  id: string;
  workspace_id: string;
  installation_id: number;
  github_account_id: number;
  github_account_login: string;
  target_type: string;
  repository_selection: string;
  permissions: Record<string, unknown>;
  status: "active" | "suspended" | "deleted";
  suspended_at: Date | null;
  last_check_status: "unchecked" | "healthy" | "app_removed" | "suspended" | "repository_access_removed" | "unavailable";
  last_check_reason: string | null;
  last_checked_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface GitHubRepository {
  id: string;
  installation_id: string;
  workspace_id: string;
  repo_id: number;
  full_name: string;
  owner: string;
  default_branch: string | null;
  private: boolean;
  enabled_status: "enabled" | "disabled" | "removed";
  created_at: Date;
  updated_at: Date;
}

function rowToOnboardingSession(row: typeof onboardingSessions.$inferSelect): OnboardingSession {
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    user_id: row.userId,
    state: row.state,
    status: row.status as OnboardingSession["status"],
    expires_at: row.expiresAt,
    consumed_at: row.consumedAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

function rowToInstallation(row: typeof githubInstallations.$inferSelect): GitHubInstallation {
  return {
    id: row.id,
    workspace_id: row.workspaceId ?? "",
    installation_id: toSafeInteger(row.installationId ?? 0, "installation_id"),
    github_account_id: toSafeInteger(row.githubAccountId ?? 0, "github_account_id"),
    github_account_login: row.githubAccountLogin ?? "",
    target_type: row.targetType ?? "",
    repository_selection: row.repositorySelection ?? "",
    permissions: row.permissions ?? {},
    status: row.status as GitHubInstallation["status"],
    suspended_at: row.suspendedAt,
    last_check_status: row.lastCheckStatus as GitHubInstallation["last_check_status"],
    last_check_reason: row.lastCheckReason,
    last_checked_at: row.lastCheckedAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

function rowToRepository(row: typeof githubRepositories.$inferSelect): GitHubRepository {
  return {
    id: row.id,
    installation_id: row.installationId,
    workspace_id: row.workspaceId,
    repo_id: toSafeInteger(row.repoId, "repo_id"),
    full_name: row.fullName,
    owner: row.owner,
    default_branch: row.defaultBranch,
    private: row.private,
    enabled_status: row.enabledStatus as GitHubRepository["enabled_status"],
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

export async function createOnboardingSession(input: {
  workspaceId: string;
  userId: string;
  state: string;
  expiresAt: Date;
}): Promise<OnboardingSession> {
  const db = getDb();
  const id = uuid().replace(/-/g, "");
  const rows = await db
    .insert(onboardingSessions)
    .values({
      id,
      workspaceId: input.workspaceId,
      userId: input.userId,
      state: input.state,
      status: "installing",
      expiresAt: input.expiresAt,
    })
    .returning();
  return rowToOnboardingSession(rows[0]);
}

export async function consumeOnboardingSession(input: {
  state: string;
  userId: string;
  workspaceId: string;
}): Promise<OnboardingSession | null> {
  const db = getDb();
  const rows = await db
    .update(onboardingSessions)
    .set({ status: "consumed", consumedAt: sql`NOW()`, updatedAt: sql`NOW()` })
    .where(and(
      eq(onboardingSessions.state, input.state),
      eq(onboardingSessions.userId, input.userId),
      eq(onboardingSessions.workspaceId, input.workspaceId),
      eq(onboardingSessions.status, "installing"),
      isNull(onboardingSessions.consumedAt),
      gt(onboardingSessions.expiresAt, sql`NOW()`),
    ))
    .returning();
  return rows[0] ? rowToOnboardingSession(rows[0]) : null;
}

export async function diagnoseOnboardingSessionFailure(input: {
  state: string;
  userId: string;
  workspaceId: string;
}): Promise<string> {
  const db = getDb();
  const row = await db.query.onboardingSessions.findFirst({
    columns: {
      userId: true,
      workspaceId: true,
      status: true,
      consumedAt: true,
      expiresAt: true,
    },
    where: eq(onboardingSessions.state, input.state),
  });
  if (!row) {
    return "invalid_onboarding_state";
  }
  if (row.userId !== input.userId || row.workspaceId !== input.workspaceId) {
    return "onboarding_state_owner_mismatch";
  }
  if (row.status === "expired" || row.expiresAt <= new Date()) {
    return "expired_onboarding_state";
  }
  if (row.status === "consumed" || row.consumedAt) {
    return "replayed_onboarding_state";
  }
  if (row.status === "failed") {
    return "failed_onboarding_state";
  }
  return "invalid_onboarding_state";
}

export async function expireOnboardingSession(state: string): Promise<void> {
  const db = getDb();
  await db
    .update(onboardingSessions)
    .set({ status: "expired", updatedAt: sql`NOW()` })
    .where(and(
      eq(onboardingSessions.state, state),
      eq(onboardingSessions.status, "installing"),
      lte(onboardingSessions.expiresAt, sql`NOW()`),
    ));
}

export async function expireOnboardingSessionsForWorkspace(workspaceId: string): Promise<number> {
  const db = getDb();
  const rows = await db
    .update(onboardingSessions)
    .set({ status: "expired", updatedAt: sql`NOW()` })
    .where(and(
      eq(onboardingSessions.workspaceId, workspaceId),
      eq(onboardingSessions.status, "installing"),
      lte(onboardingSessions.expiresAt, sql`NOW()`),
    ))
    .returning({ id: onboardingSessions.id });
  return rows.length;
}

export async function markActiveOnboardingSessionsFailedForWorkspace(
  workspaceId: string,
): Promise<number> {
  const db = getDb();
  const rows = await db
    .update(onboardingSessions)
    .set({ status: "failed", updatedAt: sql`NOW()` })
    .where(and(eq(onboardingSessions.workspaceId, workspaceId), eq(onboardingSessions.status, "installing")))
    .returning({ id: onboardingSessions.id });
  return rows.length;
}

export async function countActiveOnboardingSessionsForWorkspace(workspaceId: string): Promise<number> {
  const db = getDb();
  const rows = await db
    .select({ count: sql<number>`COUNT(*)::int` })
    .from(onboardingSessions)
    .where(and(
      eq(onboardingSessions.workspaceId, workspaceId),
      eq(onboardingSessions.status, "installing"),
      gt(onboardingSessions.expiresAt, sql`NOW()`),
    ));
  return Number(rows[0]?.count ?? 0);
}

export async function markOnboardingSessionFailed(state: string): Promise<void> {
  const db = getDb();
  await db
    .update(onboardingSessions)
    .set({ status: "failed", updatedAt: sql`NOW()` })
    .where(and(eq(onboardingSessions.state, state), eq(onboardingSessions.status, "installing")));
}

export async function upsertGitHubIdentity(input: {
  userId: string;
  githubUserId: number;
  login: string;
  avatarUrl?: string | null;
  scope?: string | null;
}): Promise<void> {
  const db = getDb();
  const id = uuid().replace(/-/g, "");
  await db
    .insert(githubIdentities)
    .values({
      id,
      userId: input.userId,
      githubUserId: input.githubUserId,
      login: input.login,
      avatarUrl: input.avatarUrl ?? null,
      scope: input.scope ?? null,
    })
    .onConflictDoUpdate({
      target: [githubIdentities.userId, githubIdentities.githubUserId],
      set: {
        login: input.login,
        avatarUrl: input.avatarUrl ?? null,
        scope: input.scope ?? null,
        updatedAt: sql`NOW()`,
      },
    });
}

export async function upsertInstallation(input: {
  workspaceId: string;
  installationId: number;
  githubAccountId: number;
  githubAccountLogin: string;
  targetType: string;
  repositorySelection: string;
  permissions: Record<string, unknown>;
  status: "active" | "suspended" | "deleted";
  suspendedAt?: Date | null;
}): Promise<GitHubInstallation> {
  const db = getDb();
  const id = uuid().replace(/-/g, "");
  const rows = await db
    .insert(githubInstallations)
    .values({
      id,
      workspaceId: input.workspaceId,
      installationId: input.installationId,
      githubAccountId: input.githubAccountId,
      githubAccountLogin: input.githubAccountLogin,
      targetType: input.targetType,
      repositorySelection: input.repositorySelection,
      permissions: input.permissions,
      status: input.status,
      suspendedAt: input.suspendedAt ?? null,
    })
    .onConflictDoUpdate({
      target: [githubInstallations.workspaceId, githubInstallations.installationId],
      targetWhere: sql`${githubInstallations.workspaceId} IS NOT NULL AND ${githubInstallations.installationId} IS NOT NULL`,
      set: {
        githubAccountId: input.githubAccountId,
        githubAccountLogin: input.githubAccountLogin,
        targetType: input.targetType,
        repositorySelection: input.repositorySelection,
        permissions: input.permissions,
        status: input.status,
        suspendedAt: input.suspendedAt ?? null,
        updatedAt: sql`NOW()`,
      },
    })
    .returning();
  const installation = rowToInstallation(rows[0]);
  if (input.status !== "active") await revokeMcpConnectionsForWorkspace(input.workspaceId);
  return installation;
}

export async function replaceRepositories(input: {
  workspaceId: string;
  installationRowId: string;
  repositories: Array<{
    repoId: number;
    fullName: string;
    owner: string;
    defaultBranch?: string | null;
    private: boolean;
    enabled: boolean;
  }>;
}): Promise<GitHubRepository[]> {
  const db = getDb();
  const existing = await db.select({ id: githubRepositories.id, repoId: githubRepositories.repoId })
    .from(githubRepositories)
    .where(and(
      eq(githubRepositories.workspaceId, input.workspaceId),
      eq(githubRepositories.installationId, input.installationRowId),
    ));
  await db
    .update(githubRepositories)
    .set({ enabledStatus: "removed", updatedAt: sql`NOW()` })
    .where(and(
      eq(githubRepositories.workspaceId, input.workspaceId),
      eq(githubRepositories.installationId, input.installationRowId),
    ));

  const revokedRepositoryIds = new Set(
    input.repositories.filter((repo) => !repo.enabled).map((repo) => repo.repoId),
  );
  for (const repository of existing) {
    if (!input.repositories.some((repo) => repo.repoId === repository.repoId && repo.enabled)
      || revokedRepositoryIds.has(repository.repoId)) {
      await revokeMcpConnectionsForRepository(repository.id);
    }
  }

  const rows: GitHubRepository[] = [];
  for (const repo of input.repositories) {
    const id = uuid().replace(/-/g, "");
    const result = await db
      .insert(githubRepositories)
      .values({
        id,
        installationId: input.installationRowId,
        workspaceId: input.workspaceId,
        repoId: repo.repoId,
        fullName: repo.fullName,
        owner: repo.owner,
        defaultBranch: repo.defaultBranch ?? null,
        private: repo.private,
        enabledStatus: repo.enabled ? "enabled" : "disabled",
      })
      .onConflictDoUpdate({
        target: [githubRepositories.workspaceId, githubRepositories.repoId],
        set: {
          installationId: input.installationRowId,
          fullName: repo.fullName,
          owner: repo.owner,
          defaultBranch: repo.defaultBranch ?? null,
          private: repo.private,
          enabledStatus: repo.enabled ? "enabled" : "disabled",
          updatedAt: sql`NOW()`,
        },
      })
      .returning();
    rows.push(rowToRepository(result[0]));
  }
  return rows;
}

export async function getEnabledRepositoryForWorkspace(
  workspaceId: string,
): Promise<{ installation: GitHubInstallation; repository: GitHubRepository } | null> {
  const db = getDb();
  const rows = await db
    .select({ installation: githubInstallations, repository: githubRepositories })
    .from(githubInstallations)
    .innerJoin(workspaces, and(eq(workspaces.id, githubInstallations.workspaceId), eq(workspaces.storageKind, "github")))
    .innerJoin(githubRepositories, eq(githubRepositories.installationId, githubInstallations.id))
    .where(and(
      eq(githubInstallations.workspaceId, workspaceId),
      eq(githubRepositories.workspaceId, workspaceId),
      eq(githubRepositories.enabledStatus, "enabled"),
    ))
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  return {
    installation: rowToInstallation(row.installation),
    repository: rowToRepository(row.repository),
  };
}

export async function getSelectedRepositoryForWorkspace(
  workspaceId: string,
): Promise<{ installation: GitHubInstallation; repository: GitHubRepository } | null> {
  const db = getDb();
  const rows = await db
    .select({ installation: githubInstallations, repository: githubRepositories })
    .from(githubInstallations)
    .innerJoin(workspaces, and(eq(workspaces.id, githubInstallations.workspaceId), eq(workspaces.storageKind, "github")))
    .innerJoin(githubRepositories, eq(githubRepositories.installationId, githubInstallations.id))
    .innerJoin(workspaceLedgerConfigs, eq(workspaceLedgerConfigs.repositoryId, githubRepositories.id))
    .where(and(eq(githubInstallations.workspaceId, workspaceId), eq(githubRepositories.workspaceId, workspaceId), eq(workspaceLedgerConfigs.workspaceId, workspaceId)))
    .limit(1);
  const row = rows[0];
  return row ? { installation: rowToInstallation(row.installation), repository: rowToRepository(row.repository) } : null;
}

export async function recordInstallationHealthCheck(input: {
  installationRowId: string;
  status: GitHubInstallation["last_check_status"];
  reason?: string | null;
}): Promise<void> {
  const db = getDb();
  await db.update(githubInstallations).set({
    lastCheckStatus: input.status,
    lastCheckReason: input.reason ?? null,
    lastCheckedAt: new Date(),
    updatedAt: sql`NOW()`,
    ...(input.status === "app_removed" ? { status: "deleted" } : {}),
    ...(input.status === "suspended" ? { status: "suspended" } : {}),
    ...(input.status === "healthy" ? { status: "active", suspendedAt: null } : {}),
  }).where(eq(githubInstallations.id, input.installationRowId));
}

export async function recordSelectedRepositoryAccess(input: {
  repositoryRowId: string;
  accessible: boolean;
}): Promise<void> {
  const db = getDb();
  await db.update(githubRepositories).set({
    enabledStatus: input.accessible ? "enabled" : "removed",
    updatedAt: sql`NOW()`,
  }).where(eq(githubRepositories.id, input.repositoryRowId));
  if (!input.accessible) await revokeMcpConnectionsForRepository(input.repositoryRowId);
}

/** Disconnect the workspace locally while retaining its ledger setup as an inactive snapshot. */
export async function resetGitHubBindingForWorkspace(workspaceId: string): Promise<{ revokedConnections: number }> {
  return getDb().transaction(async (tx) => {
    const [workspace] = await tx.select({ integrationStatus: workspaces.integrationStatus })
      .from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
    if (!workspace) throw new Error("Workspace not found");
    const status = String(workspace.integrationStatus);
    if (!isGitHubIntegrationStatus(status)) throw new Error("Unknown GitHub integration status");
    if (status !== "not_connected") assertValidTransition(status, "not_connected");

    await tx.update(workspaces).set({
      integrationStatus: "not_connected",
      integrationStatusReason: "user_requested_reset",
      updatedAt: sql`NOW()`,
    }).where(eq(workspaces.id, workspaceId));
    await tx.update(githubRepositories).set({
      enabledStatus: "disabled",
      updatedAt: sql`NOW()`,
    }).where(eq(githubRepositories.workspaceId, workspaceId));
    await tx.update(githubInstallations).set({
      lastCheckStatus: "unchecked",
      lastCheckReason: null,
      lastCheckedAt: null,
      updatedAt: sql`NOW()`,
    }).where(eq(githubInstallations.workspaceId, workspaceId));
    await tx.update(onboardingSessions).set({ status: "expired", updatedAt: sql`NOW()` })
      .where(and(eq(onboardingSessions.workspaceId, workspaceId), eq(onboardingSessions.status, "installing")));

    const revokedConnections = await revokeMcpConnectionsForWorkspaceInTransaction(tx, workspaceId);
    return { revokedConnections };
  });
}

function toSafeInteger(value: number | string, fieldName: string): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid GitHub ${fieldName}`);
  }
  return parsed;
}

/** Exact durable revisions, including PostgreSQL timestamp precision. Never telemetry. */
export async function getRepositoryAuthorizationRevision(workspaceId: string, installationId: number, repositoryId: number): Promise<string | null> {
  const result = await getDb().execute(sql`
    SELECT concat_ws(':', i.id, r.id, w.id, i.updated_at::text, r.updated_at::text, w.updated_at::text) AS revision
    FROM github_installations i JOIN github_repositories r ON r.installation_id = i.id
    JOIN workspaces w ON w.id = r.workspace_id
    WHERE w.id = ${workspaceId} AND w.storage_kind = 'github' AND i.workspace_id = w.id AND r.workspace_id = w.id
      AND i.installation_id = ${installationId} AND r.repo_id = ${repositoryId}
      AND i.status = 'active' AND r.enabled_status = 'enabled'
      AND w.integration_status NOT IN ('revoked', 'suspended')
  `);
  return result.rows.length === 1 ? String(result.rows[0].revision) : null;
}

export async function getWorkspaceHealthRevision(workspaceId: string): Promise<string | null> {
  const result = await getDb().execute(sql`
    SELECT concat_ws(':', i.id, r.id, i.updated_at::text, r.updated_at::text, w.updated_at::text, c.updated_at::text) AS revision
    FROM workspaces w JOIN workspace_ledger_configs c ON c.workspace_id = w.id
    JOIN github_repositories r ON r.id = c.repository_id
    JOIN github_installations i ON i.id = r.installation_id
    WHERE w.id = ${workspaceId} AND w.storage_kind = 'github' AND r.workspace_id = w.id AND i.workspace_id = w.id
  `);
  return result.rows.length === 1 ? String(result.rows[0].revision) : null;
}

/** Lock and compare all authorization rows before committing a remote observation. */
export async function commitWorkspaceHealth(input: {
  workspaceId: string; revision: string; status: GitHubInstallation["last_check_status"]; reason: string | null;
}): Promise<{ recovered: boolean } | null> {
  return getDb().transaction(async (tx) => {
    const rows = await tx.execute(sql`
      SELECT i.id AS installation_id, r.id AS repository_id, w.integration_status,
        concat_ws(':', i.id, r.id, i.updated_at::text, r.updated_at::text, w.updated_at::text, c.updated_at::text) AS revision,
        c.setup_status, c.validation_status, c.beancount_entry_path, c.sidecar_main_path,
        c.sidecar_write_dir, c.validated_head_sha, c.validated_at
      FROM workspaces w JOIN workspace_ledger_configs c ON c.workspace_id = w.id
      JOIN github_repositories r ON r.id = c.repository_id
      JOIN github_installations i ON i.id = r.installation_id
      WHERE w.id = ${input.workspaceId} AND w.storage_kind = 'github' AND r.workspace_id = w.id AND i.workspace_id = w.id
      FOR UPDATE OF w, c, r, i
    `);
    const row = rows.rows[0];
    if (!row || row.revision !== input.revision) return null;
    const healthy = input.status === "healthy";
    await tx.update(githubInstallations).set({
      lastCheckStatus: input.status, lastCheckReason: input.reason, lastCheckedAt: new Date(), updatedAt: sql`clock_timestamp()`,
      ...(healthy ? { status: "active", suspendedAt: null } : {}),
      ...(input.status === "app_removed" ? { status: "deleted" } : {}),
      ...(input.status === "suspended" ? { status: "suspended" } : {}),
    }).where(eq(githubInstallations.id, String(row.installation_id)));
    if (healthy || input.status === "repository_access_removed") {
      await tx.update(githubRepositories).set({ enabledStatus: healthy ? "enabled" : "removed", updatedAt: sql`clock_timestamp()` })
        .where(eq(githubRepositories.id, String(row.repository_id)));
    }
    const recovered = healthy && ["revoked", "suspended"].includes(String(row.integration_status))
      && row.setup_status === "completed" && row.validation_status === "valid"
      && Boolean(row.beancount_entry_path && row.sidecar_main_path && row.sidecar_write_dir && row.validated_head_sha && row.validated_at);
    if (recovered || (row.integration_status === "ready" && ["app_removed", "suspended", "repository_access_removed"].includes(input.status))) {
      await tx.update(workspaces).set({
        integrationStatus: recovered ? "ready" : input.status === "suspended" ? "suspended" : "revoked",
        integrationStatusReason: recovered ? null : input.reason, updatedAt: sql`clock_timestamp()`,
      }).where(eq(workspaces.id, input.workspaceId));
    }
    if (["app_removed", "suspended", "repository_access_removed"].includes(input.status)) {
      await revokeMcpConnectionsForWorkspaceInTransaction(tx, input.workspaceId);
    }
    return { recovered };
  });
}
