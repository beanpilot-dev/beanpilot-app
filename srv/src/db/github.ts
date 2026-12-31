import { and, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { getDb } from "./drizzle.js";
import { accessReference } from "./ledger-access.js";
import { revokeMcpConnectionsForWorkspaceInTransaction } from "./mcp-connections.js";
import {
  githubIdentities,
  githubInstallations,
  githubRepositories,
  onboardingSessions,
  workspaces,
  workspaceMembers,
  workspaceLedgerConfigs,
} from "./schema.js";
import { beginLedgerSetup } from "./onboarding.js";
import type { GitHubInstallationDetails, GitHubRepositoryDetails } from "../services/github.js";
import { assertValidTransition, canStartOnboarding, isGitHubIntegrationStatus } from "../services/github-state.js";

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
  authorized_github_user_id: number | null;
  user_permission: "read" | "write" | null;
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
    authorized_github_user_id: row.authorizedGithubUserId,
    user_permission: row.userPermission,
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

type Transaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

async function lockWorkspace(tx: Transaction, workspaceId: string) {
  const [workspace] = await tx.select({ status: workspaces.integrationStatus }).from(workspaces)
    .where(and(eq(workspaces.id, workspaceId), eq(workspaces.storageKind, "github"))).for("update");
  if (!workspace || !isGitHubIntegrationStatus(workspace.status)) throw new Error("github_onboarding_invalid_status");
  return workspace.status;
}

// A callback can have consumed its state but still be waiting on GitHub.
// Retire even an expired callback. A late failure must not mark the next
// installation as failed after the new session takes the workspace lock.
async function supersedeCallbacks(tx: Transaction, workspaceId: string) {
  await tx.execute(sql`UPDATE onboarding_sessions SET
    status=CASE WHEN expires_at<=now() THEN 'expired' ELSE 'failed' END, updated_at=now()
    WHERE workspace_id=${workspaceId} AND status IN ('installing','consumed')`);
}

export async function createOnboardingSession(input: {
  workspaceId: string;
  userId: string;
  state: string;
  expiresAt: Date;
}): Promise<boolean> {
  return getDb().transaction(async tx => {
    const status = await lockWorkspace(tx, input.workspaceId);
    if (!canStartOnboarding(status)) return false;
    await supersedeCallbacks(tx, input.workspaceId);
    if (status === "not_connected") {
      // Older versions could re-enable an inactive snapshot during a recheck.
      await tx.update(githubRepositories).set({ enabledStatus: "disabled", updatedAt: sql`clock_timestamp()` })
        .where(eq(githubRepositories.workspaceId, input.workspaceId));
    }
    await tx.insert(onboardingSessions).values({
      id: uuid().replace(/-/g, ""), ...input, status: "installing",
    });
    await tx.update(workspaces).set({ integrationStatus: "installing",
      integrationStatusReason: null, updatedAt: sql`clock_timestamp()` }).where(eq(workspaces.id, input.workspaceId));
    return true;
  });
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

export async function failOnboardingSession(session: OnboardingSession, reason: string): Promise<void> {
  await getDb().transaction(async tx => {
    if (await lockWorkspace(tx, session.workspace_id) !== "installing") return;
    const updated = await tx.update(onboardingSessions)
      .set({ status: "failed", updatedAt: sql`clock_timestamp()` })
      .where(and(eq(onboardingSessions.id, session.id), eq(onboardingSessions.workspaceId, session.workspace_id),
        eq(onboardingSessions.userId, session.user_id), eq(onboardingSessions.status, "consumed")))
      .returning({ id: onboardingSessions.id });
    if (updated.length) {
      await tx.update(workspaces).set({ integrationStatus: "failed", integrationStatusReason: reason,
        updatedAt: sql`clock_timestamp()` }).where(eq(workspaces.id, session.workspace_id));
    }
  });
}

async function requireCurrentCallback(tx: Transaction, session: OnboardingSession) {
  const proof = await tx.execute(sql`SELECT 1 FROM onboarding_sessions
    WHERE id=${session.id} AND workspace_id=${session.workspace_id} AND user_id=${session.user_id}
      AND status='consumed' AND expires_at>clock_timestamp() FOR SHARE`);
  if (proof.rows.length !== 1) throw new Error("expired_onboarding_state");
}

export async function upsertGitHubIdentity(session: OnboardingSession, input: {
  githubUserId: number;
  login: string;
  avatarUrl?: string | null;
  scope?: string | null;
}): Promise<string> {
  return getDb().transaction(async tx => {
    const verificationId = uuid().replace(/-/g, "");
    const values = { verificationId, login: input.login, avatarUrl: input.avatarUrl ?? null, scope: input.scope ?? null };
    await tx.insert(githubIdentities)
      .values({ id: uuid().replace(/-/g, ""), userId: session.user_id, githubUserId: input.githubUserId, ...values })
      .onConflictDoUpdate({
        target: [githubIdentities.userId, githubIdentities.githubUserId],
        set: { ...values, updatedAt: sql`clock_timestamp()` },
      });
    // Take the actor lock before the session lock, as in revocation. A
    // superseded OAuth response rolls back without replacing a newer proof.
    await requireCurrentCallback(tx, session);
    return verificationId;
  });
}

/** Serialize prospective claims by GitHub's immutable repository ID. A removed
 * selected repository remains reserved through an outage. Only an explicit
 * disconnect (disabled snapshot) or a committed replacement releases it.
 * Existing duplicate owners may continue their own selection without adding
 * another workspace to the group. */
async function checkRepositoryClaim(tx: Transaction, workspaceId: string, repoId: number) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"github.repo:" + repoId},0))`);
  const claims = await tx.execute<{ workspace_id: string }>(sql`
    SELECT r.workspace_id FROM github_repositories r
    JOIN workspaces w ON w.id=r.workspace_id AND w.storage_kind='github'
    LEFT JOIN workspace_ledger_configs c ON c.workspace_id=w.id AND c.repository_id=r.id
    WHERE r.repo_id=${repoId} AND w.integration_status<>'not_connected'
      AND (r.enabled_status='enabled' OR (r.enabled_status='removed' AND c.repository_id IS NOT NULL))`);
  if (claims.rows.length && !claims.rows.some(row => row.workspace_id === workspaceId)) {
    throw new Error("github_repository_in_use");
  }
}

export async function commitGitHubBinding(session: OnboardingSession, input: {
  verificationId: string;
  githubUserId: number;
  userPermission: "read" | "write";
  installation: GitHubInstallationDetails;
  repository: GitHubRepositoryDetails;
}): Promise<void> {
  const { installation, repository } = input;
  const workspaceId = session.workspace_id;
  await getDb().transaction(async tx => {
    // The OAuth proof precedes the user-scoped list. Hold its row until the
    // grant is stored, so a revocation either wins first or clears the grant.
    const actor = await tx.execute(sql`
      SELECT 1 FROM github_identities g JOIN workspace_members m ON m.user_id=g.user_id
      WHERE g.user_id=${session.user_id} AND m.workspace_id=${workspaceId} AND m.role='owner'
        AND g.github_user_id=${input.githubUserId} AND g.verification_id=${input.verificationId}
      FOR SHARE OF g,m`);
    if (actor.rows.length !== 1) throw new Error("github_user_cannot_access_installation");
    if (await lockWorkspace(tx, workspaceId) !== "installing") throw new Error("expired_onboarding_state");
    await checkRepositoryClaim(tx, workspaceId, repository.repoId);
    await requireCurrentCallback(tx, session);

    const installationValues = {
      githubAccountId: installation.account.id, githubAccountLogin: installation.account.login,
      authorizedGithubUserId: input.githubUserId, userPermission: input.userPermission,
      lastCheckStatus: "unchecked", lastCheckedAt: null, lastCheckReason: null,
      targetType: installation.targetType, repositorySelection: installation.repositorySelection,
      permissions: installation.permissions, status: "active", suspendedAt: null,
    };
    const [row] = await tx.insert(githubInstallations)
      .values({ id: uuid().replace(/-/g, ""), workspaceId, installationId: installation.id, ...installationValues })
      .onConflictDoUpdate({
        target: [githubInstallations.workspaceId, githubInstallations.installationId],
        targetWhere: sql`${githubInstallations.workspaceId} IS NOT NULL AND ${githubInstallations.installationId} IS NOT NULL`,
        set: { ...installationValues, updatedAt: sql`clock_timestamp()` },
      })
      .returning({ id: githubInstallations.id });

    // The one-enabled constraint is per workspace, even across App reinstalls.
    await tx.update(githubRepositories).set({ enabledStatus: "removed", updatedAt: sql`clock_timestamp()` })
      .where(and(eq(githubRepositories.workspaceId, workspaceId), eq(githubRepositories.enabledStatus, "enabled")));
    const values = { ...repository, installationId: row.id, enabledStatus: "enabled" };
    const [selected] = await tx.insert(githubRepositories)
      .values({ id: uuid().replace(/-/g, ""), workspaceId, ...values })
      .onConflictDoUpdate({
        target: [githubRepositories.workspaceId, githubRepositories.repoId],
        set: { ...values, updatedAt: sql`clock_timestamp()` },
      })
      .returning({ id: githubRepositories.id });
    await revokeMcpConnectionsForWorkspaceInTransaction(tx, workspaceId);
    await beginLedgerSetup(tx, { workspaceId, repositoryId: selected.id });
    assertValidTransition("installing", "setting_up");
    await tx.update(workspaces).set({ integrationStatus: "setting_up",
      integrationStatusReason: null, updatedAt: sql`clock_timestamp()` }).where(eq(workspaces.id, workspaceId));
  });
}

export async function getEnabledRepositoryForWorkspace(
  workspaceId: string,
): Promise<{ installation: GitHubInstallation; repository: GitHubRepository } | null> {
  const current = await getSelectedRepositoryForWorkspace(workspaceId);
  return current?.repository.enabled_status === "enabled" ? current : null;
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

/** Return the version and the named repository in a single database snapshot.
 * A concurrent switch cannot pair the old repository with the new reset grant. */
export async function getGitHubWorkspaceSnapshot(workspaceId: string, userId: string) {
  const [row] = await getDb().select({
    workspace: workspaces,
    ledger: workspaceLedgerConfigs,
    installation: githubInstallations,
    repository: githubRepositories,
  }).from(workspaces)
    .innerJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, workspaces.id),
      eq(workspaceMembers.role, "owner"), eq(workspaceMembers.userId, userId)))
    .leftJoin(workspaceLedgerConfigs, and(eq(workspaceLedgerConfigs.workspaceId, workspaces.id),
      eq(workspaces.storageKind, "github")))
    .leftJoin(githubRepositories, and(eq(githubRepositories.id, workspaceLedgerConfigs.repositoryId),
      eq(githubRepositories.workspaceId, workspaces.id)))
    .leftJoin(githubInstallations, and(eq(githubInstallations.id, githubRepositories.installationId),
      eq(githubInstallations.workspaceId, workspaces.id)))
    .where(eq(workspaces.id, workspaceId));
  if (!row) return null;
  const { id, name, integrationStatus, integrationStatusReason, storageKind, managementVersion } = row.workspace;
  return {
    workspace: { id, name, integration_status: integrationStatus, integration_status_reason: integrationStatusReason },
    accessId: storageKind === "github" ? accessReference({ workspaceId, userId, version: managementVersion }) : null,
    reserved: integrationStatus !== "not_connected" && !!row.repository && row.repository.enabledStatus !== "disabled",
    linked: row.installation && row.repository && row.ledger ? {
      installation: rowToInstallation(row.installation),
      repository: rowToRepository(row.repository),
      ledger: row.ledger,
    } : null,
  };
}

/** Disconnect only the exact selection the owner confirmed. */
export async function resetGitHubBindingForWorkspace(
  workspaceId: string, userId: string, accessId: string,
): Promise<{ revokedConnections: number } | null> {
  return getDb().transaction(async (tx) => {
    const result = await tx.execute<{ integration_status: string; management_version: string }>(sql`
      SELECT w.integration_status, w.management_version FROM workspaces w
      JOIN workspace_members m ON m.workspace_id=w.id AND m.role='owner'
      WHERE w.id=${workspaceId} AND w.storage_kind='github' AND m.user_id=${userId}
      FOR UPDATE OF w`);
    const row = result.rows[0];
    if (!row || !isGitHubIntegrationStatus(row.integration_status)
      || accessReference({ workspaceId, userId, version: row.management_version }) !== accessId) return null;
    const status = row.integration_status;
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
    await tx.execute(sql`UPDATE ledger_setup_attempts SET status='cancelled', updated_at=now()
      WHERE workspace_id=${workspaceId} AND status='active'`);
    await supersedeCallbacks(tx, workspaceId);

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

/** A user revocation has no installation identifier. Retire only that
 * actor's installation grants. An installation alone cannot recover them. */
export async function revokeGitHubActor(githubUserId: number) {
  return getDb().transaction(async tx => {
    await tx.update(githubIdentities).set({
      verificationId: null, updatedAt: sql`clock_timestamp()`,
    }).where(eq(githubIdentities.githubUserId, githubUserId));
    // Installation updates also retire management via a workspace trigger.
    // Take workspace locks first, in a stable order shared with reset/binding.
    await tx.execute(sql`
      SELECT w.id FROM workspaces w WHERE w.storage_kind='github'
        AND EXISTS (SELECT 1 FROM github_installations i
          WHERE i.workspace_id=w.id AND i.authorized_github_user_id=${githubUserId})
      ORDER BY w.id FOR UPDATE`);
    const affected = await tx.execute<{ workspace_id: string; user_id: string }>(sql`
      WITH revoked AS (
        UPDATE github_installations SET authorized_github_user_id=NULL, user_permission=NULL,
          last_check_status='unavailable', last_check_reason='github_reconnect_required',
          last_checked_at=now(), updated_at=clock_timestamp()
        WHERE authorized_github_user_id=${githubUserId}
        RETURNING id, workspace_id
      )
      SELECT DISTINCT r.workspace_id, m.user_id FROM revoked r
      JOIN workspace_members m ON m.workspace_id=r.workspace_id AND m.role='owner'
      LEFT JOIN workspace_ledger_configs c ON c.workspace_id=r.workspace_id
      LEFT JOIN github_repositories g ON g.workspace_id=r.workspace_id AND g.id=c.repository_id
      JOIN workspaces w ON w.id=r.workspace_id AND w.storage_kind='github'
      WHERE w.integration_status <> 'not_connected'
        AND (g.id IS NULL OR (g.installation_id=r.id AND g.enabled_status<>'disabled'))`);
    for (const { workspace_id: workspaceId } of affected.rows) {
      // Revoke the old grant even while reconnecting. A new callback from a
      // different actor still needs its own, independently verified proof.
      await tx.execute(sql`UPDATE workspaces SET integration_status='revoked',
        integration_status_reason='github_reconnect_required', updated_at=clock_timestamp()
        WHERE id=${workspaceId} AND storage_kind='github' AND integration_status NOT IN ('not_connected','installing')`);
      await revokeMcpConnectionsForWorkspaceInTransaction(tx, workspaceId, { wait: true });
    }
    return affected.rows;
  });
}

export async function verifiedGithubLogin(userId: string, githubId: number) {
  const [actor] = await getDb().select({ login: githubIdentities.login }).from(githubIdentities)
    .where(and(eq(githubIdentities.userId, userId), eq(githubIdentities.githubUserId, githubId),
      isNotNull(githubIdentities.verificationId)));
  return actor?.login;
}

export type PublicationAuthority = { purpose: "ledger" | "initialize" | "install"; version: string };

/** Exact durable revisions, including PostgreSQL timestamp precision. Never telemetry. */
export async function getRepositoryAuthorizationRevision(
  workspaceId: string, installationId: number, repositoryId: number,
  publication?: PublicationAuthority, userId?: string,
): Promise<string | null> {
  const result = await getDb().execute(sql`
    SELECT concat_ws(':', i.id, r.id, w.id, w.management_version, i.updated_at::text, r.updated_at::text, w.updated_at::text) AS revision
    FROM github_installations i JOIN github_repositories r ON r.installation_id = i.id
    JOIN workspaces w ON w.id = r.workspace_id
    WHERE w.id = ${workspaceId} AND w.storage_kind = 'github' AND i.workspace_id = w.id AND r.workspace_id = w.id
      AND i.installation_id = ${installationId} AND r.repo_id = ${repositoryId}
      AND i.status = 'active' AND r.enabled_status = 'enabled'
      AND w.integration_status IN ('ready', 'setting_up')
      AND i.permissions->>'contents' IN ('read','write') AND i.user_permission IN ('read','write')
      AND i.authorized_github_user_id IS NOT NULL AND i.last_check_status='healthy'
      AND i.last_checked_at > now()-interval '5 minutes'
      AND EXISTS (SELECT 1 FROM workspace_ledger_configs c WHERE c.repository_id=r.id AND c.workspace_id=w.id)
      AND EXISTS (SELECT 1 FROM workspace_members m JOIN github_identities g ON g.user_id=m.user_id
          WHERE m.workspace_id=w.id AND m.role='owner' AND g.github_user_id=i.authorized_github_user_id AND g.verification_id IS NOT NULL
          ${userId ? sql`AND m.user_id=${userId}` : sql``})
      ${publication ? sql`AND w.management_version=${publication.version}
        AND i.permissions->>'contents'='write' AND i.user_permission='write'
        AND w.management_enabled=${publication.purpose==="ledger"}
        AND w.integration_status=${publication.purpose==="initialize" ? "setting_up" : "ready"}
        AND w.management_preview_hash IS NULL` : sql``}
  `);
  return result.rows.length === 1 ? String(result.rows[0].revision) : null;
}

export async function getWorkspaceHealthRevision(workspaceId: string): Promise<string | null> {
  const result = await getDb().execute(sql`
    SELECT concat_ws(':', i.id, r.id, w.management_version, i.updated_at::text, r.updated_at::text, w.updated_at::text, c.updated_at::text) AS revision
    FROM workspaces w JOIN workspace_ledger_configs c ON c.workspace_id = w.id
    JOIN github_repositories r ON r.id = c.repository_id
    JOIN github_installations i ON i.id = r.installation_id
    WHERE w.id = ${workspaceId} AND w.storage_kind = 'github' AND r.workspace_id = w.id AND i.workspace_id = w.id
      AND w.integration_status IN ('ready','setting_up','revoked','suspended') AND r.enabled_status<>'disabled'
  `);
  return result.rows.length === 1 ? String(result.rows[0].revision) : null;
}

/** Lock and compare all authorization rows before committing a remote observation. */
export async function commitWorkspaceHealth(input: {
  permissions?: Record<string, unknown>; userPermission?: "read" | "write";
  workspaceId: string; revision: string; status: GitHubInstallation["last_check_status"]; reason: string | null;
}): Promise<{ recovered: boolean } | null> {
  return getDb().transaction(async (tx) => {
    const rows = await tx.execute(sql`
      SELECT i.id AS installation_id, r.id AS repository_id, w.integration_status,
        concat_ws(':', i.id, r.id, w.management_version, i.updated_at::text, r.updated_at::text, w.updated_at::text, c.updated_at::text) AS revision,
        c.setup_status, c.validation_status, c.beancount_entry_path, c.sidecar_main_path,
        c.sidecar_write_dir, c.validated_head_sha, c.validated_at
      FROM workspaces w JOIN workspace_ledger_configs c ON c.workspace_id = w.id
      JOIN github_repositories r ON r.id = c.repository_id
      JOIN github_installations i ON i.id = r.installation_id
      WHERE w.id = ${input.workspaceId} AND w.storage_kind = 'github' AND r.workspace_id = w.id AND i.workspace_id = w.id
      AND w.integration_status IN ('ready','setting_up','revoked','suspended') AND r.enabled_status<>'disabled'
      FOR UPDATE OF w, c, r, i
    `);
    const row = rows.rows[0];
    if (!row || row.revision !== input.revision) return null;
    const healthy = input.status === "healthy";
    await tx.update(githubInstallations).set({
      lastCheckStatus: input.status, lastCheckReason: input.reason, lastCheckedAt: new Date(), updatedAt: sql`clock_timestamp()`,
      ...(healthy ? { status: "active", suspendedAt: null, permissions: input.permissions,
        userPermission: input.userPermission } : {}),
      ...(input.status === "app_removed" ? { status: "deleted" } : {}),
      ...(input.status === "suspended" ? { status: "suspended" } : {}),
    }).where(eq(githubInstallations.id, String(row.installation_id)));
    if (healthy || input.status === "repository_access_removed") {
      await tx.update(githubRepositories).set({ enabledStatus: healthy ? "enabled" : "removed", updatedAt: sql`clock_timestamp()` })
        .where(eq(githubRepositories.id, String(row.repository_id)));
    }
    const recovered = healthy && ["revoked", "suspended"].includes(String(row.integration_status))
      && row.setup_status === "completed" && ["valid", "balance_errors"].includes(String(row.validation_status))
      && Boolean(row.beancount_entry_path && row.validated_head_sha && row.validated_at);
    const lostAccess = ["app_removed", "suspended", "repository_access_removed"].includes(input.status);
    const needsReconnect = (input.reason === "github_reconnect_required" || lostAccess)
      && ["ready", "setting_up"].includes(String(row.integration_status));
    if (recovered || needsReconnect) {
      await tx.update(workspaces).set({
        integrationStatus: recovered ? "ready" : input.status === "suspended" ? "suspended" : "revoked",
        integrationStatusReason: recovered ? null : input.reason, updatedAt: sql`clock_timestamp()`,
      }).where(eq(workspaces.id, input.workspaceId));
    }
    if (lostAccess) {
      await revokeMcpConnectionsForWorkspaceInTransaction(tx, input.workspaceId, { wait: true });
    }
    return { recovered };
  });
}
