import { randomUUID } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import { recordWorkspaceActivity, WorkspaceActivityOutcome } from "../db/workspace-activity.js";
import { logOperationalEvent } from "../lib/logging.js";
import type { GitHubHealthResult } from "./github.js";

/** Record only a typed GitHub health result; no repository details or raw errors are accepted. */
export async function recordGitHubHealthActivity(input: {
  result: GitHubHealthResult;
  recovered: boolean;
  userId: string;
  workspaceId: string;
  installationRowId: string;
  requestId?: string;
  logger?: FastifyBaseLogger;
}): Promise<void> {
  const outcome: WorkspaceActivityOutcome = input.result.status === "healthy"
    ? input.recovered ? "recovered" : "healthy"
    : input.result.status === "app_removed"
      ? "app_removed"
      : input.result.status === "suspended"
        ? "suspended"
        : input.result.status === "repository_access_removed"
          ? "access_removed"
          : "unavailable";
  const requestId = input.requestId && /^[A-Za-z0-9._:-]{8,128}$/.test(input.requestId)
    ? input.requestId
    : randomUUID();
  try {
    await recordWorkspaceActivity({
      eventKey: `github.check:${requestId.slice(0, 64)}:${input.workspaceId}`,
      userId: input.userId,
      workspaceId: input.workspaceId,
      type: "github_check",
      outcome,
      requestId,
      referenceId: input.installationRowId,
    });
  } catch {
    if (input.logger) {
      logOperationalEvent(input.logger, "warn", "workspace.activity.record_failed", {
        request_id: requestId,
        user_id: input.userId,
        workspace_id: input.workspaceId,
        activity_type: "github_check",
      });
    }
  }
}
