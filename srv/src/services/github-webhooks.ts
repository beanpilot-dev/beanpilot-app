import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { getDb } from "../db/drizzle.js";
import { githubInstallations, githubRepositories, workspaceLedgerConfigs, workspaceMembers } from "../db/schema.js";
import { recordSelectedRepositoryAccess } from "../db/github.js";
import { revokeMcpConnectionsForWorkspace } from "../db/mcp-connections.js";
import { requireOwnerWorkspace, transitionWorkspaceIntegrationStatus } from "../db/workspaces.js";
import { recordWorkspaceActivity } from "../db/workspace-activity.js";
import { recheckWorkspaceGitHubHealth } from "./github-health.js";
import { fetchInstallationRepositories } from "./github.js";
import { canTransition, isGitHubIntegrationStatus } from "./github-state.js";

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
  integrationStatus: string;
  selectedRepositoryId: string | null;
  selectedRepositoryGitHubId: number | null;
  installationStatus: "active" | "suspended" | "deleted";
  lastCheckedAt: Date | null;
}

async function findInstallation(installationId: number): Promise<InstallationContext | null> {
  const db = getDb();
  const [row] = await db.select({
    installation: githubInstallations,
    workspaceId: workspaceMembers.workspaceId,
    userId: workspaceMembers.userId,
    selectedRepositoryId: workspaceLedgerConfigs.repositoryId,
    selectedRepositoryGitHubId: githubRepositories.repoId,
  }).from(githubInstallations)
    .innerJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, githubInstallations.workspaceId!), eq(workspaceMembers.role, "owner")))
    .leftJoin(workspaceLedgerConfigs, eq(workspaceLedgerConfigs.workspaceId, githubInstallations.workspaceId!))
    .leftJoin(githubRepositories, eq(githubRepositories.id, workspaceLedgerConfigs.repositoryId))
    .where(eq(githubInstallations.installationId, installationId)).limit(1);
  if (!row || !row.workspaceId || row.installation.workspaceId !== row.workspaceId) return null;
  const workspace = await requireOwnerWorkspace(row.userId);
  return {
    id: row.installation.id,
    workspaceId: row.workspaceId,
    installationId,
    userId: row.userId,
    integrationStatus: workspace.integration_status,
    selectedRepositoryId: row.selectedRepositoryId,
    selectedRepositoryGitHubId: row.selectedRepositoryGitHubId === null ? null : Number(row.selectedRepositoryGitHubId),
    installationStatus: row.installation.status as InstallationContext["installationStatus"],
    lastCheckedAt: row.installation.lastCheckedAt,
  };
}

async function recordWebhookActivity(context: InstallationContext, deliveryId: string, outcome: "app_removed" | "suspended" | "access_removed" | "unavailable"): Promise<void> {
  await recordWorkspaceActivity({
    eventKey: `github.check:${deliveryId}`,
    userId: context.userId,
    workspaceId: context.workspaceId,
    type: "github_check",
    outcome,
    requestId: deliveryId,
  });
}

async function updateInstallationState(installationRowId: string, status: "suspended" | "deleted", checkStatus: "suspended" | "app_removed"): Promise<void> {
  await getDb().update(githubInstallations).set({
    status,
    suspendedAt: status === "suspended" ? new Date() : null,
    lastCheckStatus: checkStatus,
    lastCheckReason: status === "deleted" ? "installation_deleted" : status === "suspended" ? "installation_suspended" : null,
    lastCheckedAt: new Date(),
    updatedAt: new Date(),
  }).where(eq(githubInstallations.id, installationRowId));
}

async function disableWorkspace(context: InstallationContext, state: "deleted" | "suspended", deliveryId: string): Promise<void> {
  // Deletion is terminal. A delayed suspend or unsuspend delivery must never
  // make a removed installation usable again.
  if (context.installationStatus === "deleted" && state !== "deleted") return;
  await updateInstallationState(context.id, state, state === "deleted" ? "app_removed" : "suspended");
  const target = state === "deleted" ? "revoked" : "suspended";
  if (canApplyWebhookStatus(context.integrationStatus, target)) {
    await transitionWorkspaceIntegrationStatus(context.workspaceId, target, state === "deleted" ? "installation_deleted" : "installation_suspended");
  }
  await revokeMcpConnectionsForWorkspace(context.workspaceId);
  await recordWebhookActivity(context, deliveryId, state === "deleted" ? "app_removed" : "suspended");
}

async function upsertRepository(context: InstallationContext, payload: JsonObject): Promise<string | null> {
  const id = positiveId(payload.id);
  const fullName = typeof payload.full_name === "string" ? payload.full_name : "";
  const [owner, name] = fullName.split("/");
  if (!id || !owner || !name) return null;
  const db = getDb();
  const repositoryId = await db.transaction(async (tx) => {
    const existing = await tx.query.githubRepositories.findFirst({
      columns: { id: true },
      where: and(eq(githubRepositories.workspaceId, context.workspaceId), eq(githubRepositories.repoId, id)),
    });
    const rowId = existing?.id ?? crypto.randomUUID().replace(/-/g, "");
    await tx.insert(githubRepositories).values({
      id: rowId,
      installationId: context.id,
      workspaceId: context.workspaceId,
      repoId: id,
      fullName,
      owner,
      defaultBranch: typeof payload.default_branch === "string" ? payload.default_branch : null,
      private: payload.private === true,
      // Re-added access does not authorize token minting until a live check
      // verifies the exact selected numeric repository ID.
      enabledStatus: "disabled",
    }).onConflictDoUpdate({
      target: [githubRepositories.workspaceId, githubRepositories.repoId],
      set: {
        installationId: context.id,
        fullName,
        owner,
        defaultBranch: typeof payload.default_branch === "string" ? payload.default_branch : null,
        private: payload.private === true,
        enabledStatus: "disabled",
        updatedAt: new Date(),
      },
    });
    return rowId;
  });
  return repositoryId;
}

export interface GitHubWebhookResult { accepted: boolean; processed: boolean; }

/** Process only allowlisted lifecycle actions; retries converge on the same stored state. */
export async function processGitHubWebhook(input: {
  event: string;
  action: string;
  deliveryId: string;
  payload: JsonObject;
}): Promise<GitHubWebhookResult> {
  const installationId = positiveId(obj(input.payload.installation).id);
  if (!installationId) return { accepted: true, processed: false };
  const context = await findInstallation(installationId);
  if (!context) return { accepted: true, processed: false };

  if (input.event === "installation" && input.action === "deleted") {
    await disableWorkspace(context, "deleted", input.deliveryId);
    return { accepted: true, processed: true };
  }
  if (input.event === "installation" && input.action === "suspend") {
    const suspendedAt = obj(input.payload.installation).suspended_at;
    const eventSuspendedAt = typeof suspendedAt === "string" ? new Date(suspendedAt) : null;
    if (context.installationStatus === "active" && eventSuspendedAt && Number.isFinite(eventSuspendedAt.getTime())
      && context.lastCheckedAt && eventSuspendedAt <= context.lastCheckedAt) {
      return { accepted: true, processed: true };
    }
    await disableWorkspace(context, "suspended", input.deliveryId);
    return { accepted: true, processed: true };
  }
  if (input.event === "installation" && input.action === "unsuspend") {
    if (context.installationStatus === "deleted") return { accepted: true, processed: true };
    // The shared verifier owns installation state, workspace recovery, and
    // activity recording. In particular, unavailable must preserve the
    // suspended state and must not create a second health event.
    await recheckWorkspaceGitHubHealth({
      workspaceId: context.workspaceId,
      userId: context.userId,
      logContext: { requestId: input.deliveryId, userId: context.userId, workspaceId: context.workspaceId },
    });
    // With no configured selected repository the shared verifier exits before
    // recording activity. Keep that case visible as unavailable; never label
    // an absent check as healthy.
    if (context.selectedRepositoryId === null) await recordWebhookActivity(context, input.deliveryId, "unavailable");
    return { accepted: true, processed: true };
  }
  if (input.event !== "installation_repositories" || !["added", "removed"].includes(input.action)) return { accepted: true, processed: false };

  const payload = obj(input.payload);
  if (input.action === "added") {
    if (context.installationStatus !== "active") return { accepted: true, processed: true };
    const added = Array.isArray(payload.repositories_added) ? payload.repositories_added : [];
    const addedIds = new Set(added.map((item) => positiveId(obj(item).id)).filter((id): id is number => id !== null));
    if (addedIds.size === 0) return { accepted: true, processed: true };
    const currentlyAccessible = await fetchInstallationRepositories(context.installationId);
    const currentById = new Map(currentlyAccessible.map((repository) => [repository.repoId, repository]));
    for (const id of addedIds) {
      const repository = currentById.get(id);
      if (repository) await upsertRepository(context, {
        id: repository.repoId,
        full_name: repository.fullName,
        default_branch: repository.defaultBranch,
        private: repository.private,
      });
      else await markRepositoryRemoved(context.workspaceId, id);
    }
    if (context.installationStatus === "active" && context.selectedRepositoryGitHubId !== null
      && added.some((item) => positiveId(obj(item).id) === context.selectedRepositoryGitHubId)) {
      await recheckWorkspaceGitHubHealth({
        workspaceId: context.workspaceId,
        userId: context.userId,
        logContext: { requestId: input.deliveryId, userId: context.userId, workspaceId: context.workspaceId },
      });
    }
    return { accepted: true, processed: true };
  }

  const removed = Array.isArray(payload.repositories_removed) ? payload.repositories_removed : [];
  if (context.installationStatus !== "active") return { accepted: true, processed: true };
  const removedIds = new Set(removed.map((item) => positiveId(obj(item).id)).filter((id): id is number => id !== null));
  const selectedWasRemoved = context.selectedRepositoryGitHubId !== null && removedIds.has(context.selectedRepositoryGitHubId);

  // A delayed removal delivery can arrive after GitHub has already restored
  // access. Verify current metadata before applying any webhook removal.
  const stillAccessible = await fetchInstallationRepositories(context.installationId);
  const accessibleIds = new Set(stillAccessible.map((repository) => repository.repoId));
  for (const id of removedIds) {
    if (accessibleIds.has(id) || id === context.selectedRepositoryGitHubId) continue;
    await markRepositoryRemoved(context.workspaceId, id);
  }
  if (selectedWasRemoved) {
    await recheckWorkspaceGitHubHealth({
      workspaceId: context.workspaceId,
      userId: context.userId,
      logContext: { requestId: input.deliveryId, userId: context.userId, workspaceId: context.workspaceId },
    });
  } else if ([...removedIds].some((id) => !accessibleIds.has(id))) {
    await recordWebhookActivity(context, input.deliveryId, "access_removed");
  }
  return { accepted: true, processed: true };
}

async function markRepositoryRemoved(workspaceId: string, repositoryGitHubId: number): Promise<void> {
  const db = getDb();
  const [row] = await db.select({ id: githubRepositories.id }).from(githubRepositories)
    .where(and(eq(githubRepositories.workspaceId, workspaceId), eq(githubRepositories.repoId, repositoryGitHubId))).limit(1);
  if (!row) return;
  await recordSelectedRepositoryAccess({ repositoryRowId: row.id, accessible: false });
}

function canApplyWebhookStatus(current: string, target: "revoked" | "suspended"): boolean {
  return isGitHubIntegrationStatus(current) && current !== target && canTransition(current, target);
}
