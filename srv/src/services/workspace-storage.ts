import { getConversation } from "../db/conversations.js";
import { modelScope } from "./model-policy.js";
import type { DeploymentBinding } from "./standalone-runtime.js";
import type { FastifyBaseLogger } from "fastify";
import { config as runtime } from "../config.js";
import { getLedgerConfig } from "../db/onboarding.js";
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
  acquireRepository(): Promise<RepoInfo | null>;
} & (
  | { kind: "github"; repositoryId: string }
  | { kind: "ephemeral" }
  | { kind: "standalone"; binding: DeploymentBinding }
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
    return {
      kind: "standalone", binding: scope.binding,
      // Never sent on the bound protocol. Core resolves its configured layout.
      ledger: { entry_path: "", sidecar_main_path: "", sidecar_write_dir: "" },
      async acquireRepository() {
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

  const config = await getLedgerConfig(workspaceId);
  if (
    !config
    || !config.repository_id
    || config.setup_status !== "completed"
    || config.validation_status !== "valid"
    || !config.beancount_entry_path
    || !config.sidecar_main_path
    || !config.sidecar_write_dir
  ) {
    logLedgerConfig(logContext, "warn", "ledger_config.unavailable", {
      reason: config ? "ledger_config_incomplete" : "ledger_config_missing",
      setup_status: config?.setup_status ?? null,
      validation_status: config?.validation_status ?? null,
      has_entry_path: Boolean(config?.beancount_entry_path),
      has_sidecar_main_path: Boolean(config?.sidecar_main_path),
      has_sidecar_write_dir: Boolean(config?.sidecar_write_dir),
    });
    return null;
  }

  logLedgerConfig(logContext, "debug", "ledger_config.ready", {
    repository_id: config.repository_id,
  });
  return {
    kind: "github",
    repositoryId: config.repository_id,
    ledger: {
      entry_path: config.beancount_entry_path,
      sidecar_main_path: config.sidecar_main_path,
      sidecar_write_dir: config.sidecar_write_dir,
      validated_head_sha: config.validated_head_sha,
    },
    acquireRepository: () => acquireGitHubRepository(config.repository_id, logContext),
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
