import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, isNull, ne, or, sql } from "drizzle-orm";
import { getDb } from "../db/drizzle.js";
import { githubInstallations, githubRepositories, workspaceLedgerConfigs, workspaceMembers, workspaces } from "../db/schema.js";
import { revokeGitHubActor } from "../db/github.js";
import { revokeMcpConnectionsForWorkspaceInTransaction } from "../db/mcp-connections.js";
import { recordWorkspaceActivity } from "../db/workspace-activity.js";
import { recheckWorkspaceGitHubHealth } from "./github-health.js";
import { fetchInstallationRepositories } from "./github.js";

export function verifyGitHubWebhookSignature(rawBody: Buffer, signature: string | undefined, secret: string): boolean {
  if (!signature || !/^sha256=[a-f0-9]{64}$/i.test(signature) || !secret) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const supplied = Buffer.from(signature.slice("sha256=".length), "hex");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

type JsonObject = Record<string, unknown>;
const positiveId = (value: unknown): number | null => {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};
const obj = (value: unknown): JsonObject => value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};

interface InstallationContext {
  id: string;
  workspaceId: string;
  installationId: number;
  userId: string;
  selectedRepositoryId: string | null;
  selectedRepositoryGitHubId: number | null;
  installationStatus: "active" | "suspended" | "deleted";
}

async function selectedInstallations(installationId: number): Promise<InstallationContext[]> {
  const db = getDb();
  const rows = await db.select({
    installation: githubInstallations,
    workspaceId: workspaceMembers.workspaceId,
    userId: workspaceMembers.userId,
    selectedRepositoryId: workspaceLedgerConfigs.repositoryId,
    selectedRepositoryGitHubId: githubRepositories.repoId,
  }).from(githubInstallations)
    .innerJoin(workspaces, and(eq(workspaces.id, githubInstallations.workspaceId!), eq(workspaces.storageKind, "github")))
    .innerJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, githubInstallations.workspaceId!), eq(workspaceMembers.role, "owner")))
    .leftJoin(workspaceLedgerConfigs, eq(workspaceLedgerConfigs.workspaceId, githubInstallations.workspaceId!))
    .leftJoin(githubRepositories, eq(githubRepositories.id, workspaceLedgerConfigs.repositoryId))
    .where(and(eq(githubInstallations.installationId, installationId),
      ne(workspaces.integrationStatus, "not_connected"), ne(workspaces.integrationStatus, "installing"),
      or(isNull(workspaceLedgerConfigs.repositoryId), and(
        eq(githubRepositories.installationId, githubInstallations.id), ne(githubRepositories.enabledStatus, "disabled"),
      ))));
  return rows.map(row => ({
    id: row.installation.id,
    workspaceId: row.workspaceId,
    installationId,
    userId: row.userId,
    selectedRepositoryId: row.selectedRepositoryId,
    selectedRepositoryGitHubId: row.selectedRepositoryGitHubId === null ? null : Number(row.selectedRepositoryGitHubId),
    installationStatus: row.installation.status as InstallationContext["installationStatus"],
  }));
}

async function recordWebhookActivity(context: InstallationContext, deliveryId: string, outcome: "app_removed" | "suspended" | "access_removed" | "unavailable"): Promise<void> {
  await recordWorkspaceActivity({
    eventKey: `github.check:${deliveryId}:${context.workspaceId}`,
    userId: context.userId,
    workspaceId: context.workspaceId,
    type: "github_check",
    outcome,
    requestId: deliveryId,
  });
}

type Transaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

// A reset or installation change can finish while a delivery is in flight.
// Re-read the selected installation under the same lock as the callback.
async function withCurrentInstallation(
  context: InstallationContext,
  mutate: (tx: Transaction) => Promise<void>,
  lifecycle?: { state: "deleted" | "suspended"; suspendedAt: Date | null },
): Promise<boolean> {
  return getDb().transaction(async tx => {
    const [workspace] = await tx.select({ status: workspaces.integrationStatus }).from(workspaces)
      .where(and(eq(workspaces.id, context.workspaceId), eq(workspaces.storageKind, "github"))).for("update");
    if (!workspace || ["installing", "not_connected"].includes(workspace.status)) return false;
    const current = await tx.execute<{ status: string; last_checked_at: string | Date | null }>(sql`
      SELECT i.status, i.last_checked_at FROM github_installations i
      LEFT JOIN workspace_ledger_configs c ON c.workspace_id=i.workspace_id
      LEFT JOIN github_repositories r ON r.id=c.repository_id AND r.workspace_id=c.workspace_id
      WHERE i.id=${context.id} AND i.workspace_id=${context.workspaceId}
        AND c.repository_id IS NOT DISTINCT FROM ${context.selectedRepositoryId}
        AND (c.repository_id IS NULL OR (r.installation_id=i.id AND r.enabled_status<>'disabled'))
      FOR UPDATE OF i`);
    const row = current.rows[0];
    if (!row || (lifecycle?.state !== "deleted" && row.status !== context.installationStatus)) return false;
    // A health check may finish after the initial lookup. Deletion wins over
    // suspension, but a delayed suspend cannot overwrite a newer check.
    if (row.status === "active" && lifecycle?.suspendedAt && row.last_checked_at
      && lifecycle.suspendedAt <= new Date(row.last_checked_at)) return false;
    await mutate(tx);
    return true;
  });
}

async function disableWorkspace(
  context: InstallationContext, state: "deleted" | "suspended", deliveryId: string, suspendedAt: Date | null = null,
): Promise<void> {
  // A delayed suspend cannot overwrite deletion.
  if (context.installationStatus === "deleted" && state !== "deleted") return;
  const reason = state === "deleted" ? "installation_deleted" : "installation_suspended";
  const applied = await withCurrentInstallation(context, async tx => {
    await tx.update(githubInstallations).set({
      status: state,
      suspendedAt: state === "suspended" ? new Date() : null,
      lastCheckStatus: state === "deleted" ? "app_removed" : "suspended",
      lastCheckReason: reason, lastCheckedAt: new Date(), updatedAt: sql`clock_timestamp()`,
    }).where(eq(githubInstallations.id, context.id));
    await tx.update(workspaces).set({
      integrationStatus: state === "deleted" ? "revoked" : "suspended",
      integrationStatusReason: reason, updatedAt: sql`clock_timestamp()`,
    }).where(eq(workspaces.id, context.workspaceId));
    await revokeMcpConnectionsForWorkspaceInTransaction(tx, context.workspaceId, { wait: true });
  }, { state, suspendedAt });
  if (applied) await recordWebhookActivity(context, deliveryId, state === "deleted" ? "app_removed" : "suspended");
}

export interface GitHubWebhookResult { accepted: boolean; processed: boolean; }

/** Process only allowlisted lifecycle actions; retries converge on the same stored state. */
type Webhook = { event: string; action: string; deliveryId: string; payload: JsonObject };

export async function processGitHubWebhook(input: Webhook): Promise<GitHubWebhookResult> {
  if (input.event === "github_app_authorization" && input.action === "revoked") {
    const actor = positiveId(obj(input.payload.sender).id);
    if (!actor) return { accepted: true, processed: false };
    const affected = await revokeGitHubActor(actor);
    for (const row of affected) {
      await recordWorkspaceActivity({
        userId: row.user_id, workspaceId: row.workspace_id, type: "github_check",
        eventKey: `github.check:${input.deliveryId}:${row.workspace_id}`,
        requestId: input.deliveryId, outcome: "access_removed",
      });
    }
    return { accepted: true, processed: affected.length > 0 };
  }
  const installationId = positiveId(obj(input.payload.installation).id);
  if (!installationId) return { accepted: true, processed: false };
  const contexts = await selectedInstallations(installationId);
  // One organization installation can serve several independent owners.
  // Handle all of them even if a single health check fails.
  const deliveries = await Promise.allSettled(contexts.map(context => processInstallation(context, input)));
  if (deliveries.some(result => result.status === "rejected")) throw new Error("github_webhook_incomplete");
  return { accepted: true, processed: deliveries.some(result => result.status === "fulfilled" && result.value.processed) };
}

async function processInstallation(context: InstallationContext, input: Webhook): Promise<GitHubWebhookResult> {

  if (input.event === "installation" && input.action === "deleted") {
    await disableWorkspace(context, "deleted", input.deliveryId);
    return { accepted: true, processed: true };
  }
  if (input.event === "installation" && input.action === "suspend") {
    const suspendedAt = obj(input.payload.installation).suspended_at;
    const eventSuspendedAt = typeof suspendedAt === "string" ? new Date(suspendedAt) : null;
    await disableWorkspace(context, "suspended", input.deliveryId, eventSuspendedAt);
    return { accepted: true, processed: true };
  }
  if (input.event === "installation" && ["unsuspend", "new_permissions_accepted"].includes(input.action)) {
    if (context.installationStatus === "deleted") return { accepted: true, processed: true };
    // The shared verifier owns installation state, workspace recovery, and
    // activity recording. In particular, unavailable must preserve the
    // suspended state and must not create a second health event.
    await recheckWorkspaceGitHubHealth({
      workspaceId: context.workspaceId,
      userId: context.userId,
      expectedSelection: { installation: context.id, repository: context.selectedRepositoryId },
      logContext: { requestId: input.deliveryId, userId: context.userId, workspaceId: context.workspaceId },
    });
    // With no configured selected repository the shared verifier exits before
    // recording activity. Keep that case visible as unavailable; never label
    // an absent check as healthy.
    if (context.selectedRepositoryId === null) await recordWebhookActivity(context, input.deliveryId, "unavailable");
    return { accepted: true, processed: true };
  }
  if (input.event !== "installation_repositories" || !["added", "removed"].includes(input.action)) return { accepted: true, processed: false };

  if (context.installationStatus !== "active") return { accepted: true, processed: true };
  const changed = input.action === "added" ? input.payload.repositories_added : input.payload.repositories_removed;
  if (!Array.isArray(changed)) return { accepted: true, processed: true };
  const ids = new Set(changed.map(item => positiveId(obj(item).id)).filter((id): id is number => id !== null));
  const selected = context.selectedRepositoryGitHubId !== null && ids.delete(context.selectedRepositoryGitHubId);
  if (selected) {
    // Drop the previous health revision before network I/O. A delayed event
    // can still verify as healthy, but an outage cannot keep a warm grant.
    const current = await withCurrentInstallation(context, async tx => {
      await tx.update(githubInstallations).set({
        lastCheckStatus: "unchecked", lastCheckedAt: null, updatedAt: sql`clock_timestamp()`,
      }).where(eq(githubInstallations.id, context.id));
    });
    if (!current) return { accepted: true, processed: false };
    await recheckWorkspaceGitHubHealth({
      workspaceId: context.workspaceId,
      userId: context.userId,
      expectedSelection: { installation: context.id, repository: context.selectedRepositoryId },
      logContext: { requestId: input.deliveryId, userId: context.userId, workspaceId: context.workspaceId },
    });
  }
  if (!ids.size) return { accepted: true, processed: true };

  // Additional repositories cannot activate, replace or repoint the selection.
  const accessible = await fetchInstallationRepositories(context.installationId);
  const current = new Map(accessible.map(repository => [repository.repoId, repository]));
  let removed = false;
  const applied = await withCurrentInstallation(context, async tx => {
    for (const id of ids) {
      const repository = current.get(id);
      if (!repository) {
        const updated = await tx.update(githubRepositories)
          .set({ enabledStatus: "removed", updatedAt: sql`clock_timestamp()` })
          .where(and(eq(githubRepositories.workspaceId, context.workspaceId),
            eq(githubRepositories.installationId, context.id), eq(githubRepositories.repoId, id),
            eq(githubRepositories.enabledStatus, "disabled")))
          .returning({ id: githubRepositories.id });
        if (updated.length) removed = true;
      } else if (input.action === "added") {
        await tx.insert(githubRepositories).values({
          id: crypto.randomUUID().replace(/-/g, ""),
          installationId: context.id, workspaceId: context.workspaceId,
          ...repository, enabledStatus: "disabled",
        }).onConflictDoNothing({ target: [githubRepositories.workspaceId, githubRepositories.repoId] });
      }
    }
  });
  if (applied && !selected && removed && input.action === "removed") {
    await recordWebhookActivity(context, input.deliveryId, "access_removed");
  }
  return { accepted: true, processed: applied };
}
