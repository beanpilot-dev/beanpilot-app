import { standaloneAccess } from "../db/ledger-access.js";
import { approvedVersion } from "./ledger-access.js";
import { getConversation } from "../db/conversations.js";
import { modelScope } from "./model-policy.js";
import type { DeploymentBinding } from "./standalone-runtime.js";
import type { FastifyBaseLogger } from "fastify";
import { config as runtime } from "../config.js";
import { currentHostedLedger } from "../db/hosted-ledger.js";
import type { Workspace } from "../db/workspaces.js";
import { logOperationalEvent } from "../lib/logging.js";
import type { LedgerPayload, RepoInfo } from "./agent.js";
import { demoBinding } from "./demo-binding.js";
import { acquireGitHubRepository } from "./github.js";

export const ephemeralLedger = {
  entry_path: "data/main.beancount",
  sidecar_main_path: "data/agent_inc/main.beancount",
  sidecar_write_dir: "data/agent_inc",
} as const satisfies LedgerPayload;

interface StorageContext {
  logger?: FastifyBaseLogger;
  requestId?: string;
  userId: string;
  conversationId?: string | null;
}

export type WorkspaceStorage = {
  ledger: LedgerPayload;
  acquireRepository(claimedAction?: Record<string, unknown>): Promise<RepoInfo | null>;
} & (
  | { kind: "github"; repositoryId: string; isLedgerCurrent(): Promise<boolean> }
  | { kind: "ephemeral" }
  | { kind: "standalone"; binding: DeploymentBinding; isLedgerCurrent?(): Promise<boolean> }
);

// Only the server-owned workspace selects storage. Resolve credentials after
// idempotency and approval checks, using the same binding as the ledger layout.
export async function resolveWorkspaceStorage(
  workspace: Workspace,
  context: StorageContext,
): Promise<WorkspaceStorage | null> {
  if (runtime.standalone || workspace.storage_kind === "standalone") {
    if (!runtime.standalone || workspace.storage_kind !== "standalone" || !context.conversationId) return null;
    const scope = await modelScope(context.userId);
    if (!scope.binding || scope.workspaceId !== workspace.id) return null;
    const id = context.conversationId;
    const binding = scope.binding;
    const grant = await standaloneAccess(context.userId, binding);
    if (!grant || grant.workspaceId !== workspace.id) return null;
    const isLedgerCurrent = async () => (await standaloneAccess(context.userId, binding))?.version === grant.version;
    return {
      kind: "standalone", binding, isLedgerCurrent,
      // Never sent on the bound protocol. Core resolves its configured layout.
      ledger: { entry_path: "", sidecar_main_path: "", sidecar_write_dir: "", management_id: grant.managementId },
      async acquireRepository(claimedAction) {
        if (claimedAction && (!grant.managementId || approvedVersion(claimedAction) !== grant.managementId)) return null;
        if (!await isLedgerCurrent()) return null;
        const current = await getConversation(id);
        if (!current || current.workspace_id !== scope.workspaceId || current.user_id !== scope.userId
          || (await modelScope(context.userId)).bindingId !== scope.bindingId) return null;
        return { url: "", token: "" };
      },
    };
  }
  const workspaceId = workspace.id;
  const logContext = { ...context, workspaceId };
  if (workspace.integration_status !== "ready") {
    logLedgerConfig(logContext, "warn", "ledger_config.unavailable", {
      reason: "workspace_not_ready",
      integration_status: workspace.integration_status,
    });
    return null;
  }

  const guest = demoBinding.getStore();
  if (workspace.storage_kind === "ephemeral") {
    if (!runtime.demo || !guest?.isActive() || guest.userId !== context.userId
      || guest.workspaceId !== workspaceId || !/^[0-9a-f]{32}$/.test(workspaceId)) return null;
    return {
      kind: "ephemeral",
      ledger: { ...ephemeralLedger },
      async acquireRepository() {
        if (demoBinding.getStore() !== guest || !guest.isActive()) return null;
        // Existing Agent transport. The isolated Agent resolves the ID locally.
        return { url: `demo:${workspaceId}`, token: "" };
      },
    };
  }
  if (workspace.storage_kind !== "github" || runtime.demo || guest) return null;

  const binding = { userId: context.userId, workspaceId, conversationId: context.conversationId };
  const selected = await currentHostedLedger(binding);
  if (!selected) {
    logLedgerConfig(logContext, "warn", "ledger_config.unavailable", { reason: "ledger_binding_unavailable" });
    return null;
  }

  const { repositoryId, ledger, branch } = selected;
  const isLedgerCurrent = async () => {
    const current = await currentHostedLedger(binding);
    return current?.bindingId === selected.bindingId && current.repositoryId === repositoryId
      && current.managementVersion === selected.managementVersion && current.ledger.management_id === ledger.management_id;
  };
  logLedgerConfig(logContext, "debug", "ledger_config.ready", { repository_id: repositoryId });
  return {
    kind: "github", repositoryId, ledger, isLedgerCurrent,
    async acquireRepository(claimedAction) {
      if (claimedAction && (!ledger.management_id || approvedVersion(claimedAction) !== ledger.management_id)) return null;
      const repo = await acquireGitHubRepository(repositoryId, logContext, claimedAction
        ? { purpose: "ledger", version: selected.managementVersion } : undefined);
      // Token provisioning can cross a reset or layout change. Keep the
      // branch explicit so a remote HEAD change cannot retarget this request.
      return repo && await isLedgerCurrent()
        ? { ...repo, branch, github_repository_id: selected.githubRepositoryId } : null;
    },
  };
}

function logLedgerConfig(
  context: StorageContext & { workspaceId: string },
  level: "debug" | "info" | "warn" | "error",
  event: string,
  fields: Record<string, unknown>,
): void {
  if (!context.logger) return;
  logOperationalEvent(context.logger, level, event, {
    request_id: context.requestId,
    user_id: context.userId,
    workspace_id: context.workspaceId,
    conversation_id: context.conversationId,
    ...fields,
  });
}
