import type { FastifyBaseLogger } from "fastify";
import {
  getSelectedRepositoryForWorkspace,
  getWorkspaceHealthRevision,
  commitWorkspaceHealth,
} from "../db/github.js";
import { requireOwnerWorkspace } from "../db/workspaces.js";
import { logOperationalEvent } from "../lib/logging.js";
import { recordGitHubHealthActivity } from "./github-health-activity.js";
import { checkInstallationHealth, GitHubHealthResult, GitHubLogContext } from "./github.js";

const HEALTH_FRESHNESS_MS = 5 * 60 * 1000;
const FAILURE_RETRY_DELAY_MS = 30 * 1000;

export function isGitHubHealthCheckFresh(
  status: string,
  checkedAt: Date | null,
  now = Date.now(),
): boolean {
  const age = checkedAt ? now - checkedAt.getTime() : -1;
  return status === "healthy" && age >= 0 && age < HEALTH_FRESHNESS_MS;
}

export function shouldRecheckGitHubHealth(
  status: string,
  checkedAt: Date | null,
  now = Date.now(),
): boolean {
  if (isGitHubHealthCheckFresh(status, checkedAt, now)) return false;
  const age = checkedAt ? now - checkedAt.getTime() : Number.POSITIVE_INFINITY;
  return age < 0 || age >= FAILURE_RETRY_DELAY_MS;
}

const healthChecks = new Map<string, Promise<GitHubHealthResult>>();

export async function recheckWorkspaceGitHubHealth(input: {
  workspaceId: string;
  userId: string;
  expectedSelection?: { installation: string; repository: string | null };
  logContext?: GitHubLogContext;
}): Promise<GitHubHealthResult> {
  const revision = await getWorkspaceHealthRevision(input.workspaceId);
  if (!revision) return { status: "unavailable", reasonCode: "selected_repository_unavailable" };
  const linked = await getSelectedRepositoryForWorkspace(input.workspaceId);
  if (!linked) return { status: "unavailable", reasonCode: "selected_repository_unavailable" };
  if (input.expectedSelection && (linked.installation.id !== input.expectedSelection.installation
    || linked.repository.id !== input.expectedSelection.repository)) {
    return { status: "unavailable", reasonCode: "github_authorization_changed" };
  }
  const key = `${input.workspaceId}:${revision}`;
  const existing = healthChecks.get(key);
  if (existing) return existing;
  if (healthChecks.size >= 128) return { status: "unavailable", reasonCode: "github_health_busy" };
  const operation = (async (): Promise<GitHubHealthResult> => {
  const started = performance.now();
  const result = await checkInstallationHealth({
    installationId: linked.installation.installation_id,
    repositoryId: linked.repository.repo_id,
    githubAccountId: linked.installation.github_account_id,
    githubUserId: linked.installation.authorized_github_user_id,
    userId: input.userId, fullName: linked.repository.full_name, branch: linked.repository.default_branch,
    logContext: input.logContext,
  });
  const committed = await commitWorkspaceHealth({
    workspaceId: input.workspaceId, revision, status: result.status, reason: result.reasonCode,
    permissions: result.permissions, userPermission: result.userPermission,
  });
  if (!committed) return { status: "unavailable", reasonCode: "github_authorization_changed" };
  // The committed revision proves this was the previous observation. A
  // successful probe updates freshness without displacing real activity.
  const previous = linked.installation.last_check_status;
  const recovered = committed.recovered || (result.status === "healthy" && previous === "unavailable");
  if (recovered || (result.status !== "healthy" && result.status !== previous)) {
    await recordGitHubHealthActivity({
      result,
      recovered,
      userId: input.userId,
      workspaceId: input.workspaceId,
      installationRowId: linked.installation.id,
      requestId: input.logContext?.requestId,
      logger: input.logContext?.logger,
    });
  }

  if (input.logContext?.logger) {
    logOperationalEvent(input.logContext.logger, result.status === "unavailable" ? "warn" : "info", "github.health.rechecked", {
      request_id: input.logContext.requestId,
      user_id: input.userId,
      workspace_id: input.workspaceId,
      repository_id: linked.repository.repo_id,
      check_status: result.status,
      duration_ms: Math.round(performance.now() - started),
      reason: result.reasonCode,
    });
  }
  return result;
  })();
  healthChecks.set(key, operation);
  try { return await operation; } finally { healthChecks.delete(key); }
}

/** Revalidates stale ready bindings before any request can mint a repository token. */
export async function ensureFreshWorkspaceGitHubHealth(input: {
  workspaceId: string;
  userId: string;
  expectedRepositoryId?: string;
  logger?: FastifyBaseLogger;
  requestId?: string;
}): Promise<boolean> {
  const workspace = await requireOwnerWorkspace(input.userId);
  if (workspace.id !== input.workspaceId || workspace.storage_kind !== "github" || workspace.integration_status !== "ready") return false;
  const linked = await getSelectedRepositoryForWorkspace(input.workspaceId);
  if (!linked || (input.expectedRepositoryId && linked.repository.id !== input.expectedRepositoryId)) return false;
  const checkedAt = linked.installation.last_checked_at?.getTime() ?? 0;
  const age = Date.now() - checkedAt;
  if (isGitHubHealthCheckFresh(linked.installation.last_check_status, linked.installation.last_checked_at)) return true;
  if (linked.installation.last_check_status !== "healthy" && age >= 0 && age < FAILURE_RETRY_DELAY_MS) return false;

  const result = await recheckWorkspaceGitHubHealth({
    workspaceId: input.workspaceId,
    userId: input.userId,
    logContext: { logger: input.logger, requestId: input.requestId, userId: input.userId, workspaceId: input.workspaceId },
  });
  const refreshed = await requireOwnerWorkspace(input.userId);
  return result.status === "healthy" && refreshed.id === input.workspaceId
    && refreshed.storage_kind === "github" && refreshed.integration_status === "ready";
}
