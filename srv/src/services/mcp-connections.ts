import type { FastifyBaseLogger } from "fastify";
import { config } from "../config.js";
import { getMcpDeveloperPrincipal, getMcpConnection } from "../db/mcp-connections.js";
import { getEnabledRepositoryForWorkspace } from "../db/github.js";
import { getLedgerConfig } from "../db/onboarding.js";
import { getStandaloneOwner } from "../db/standalone.js";
import { requireOwnerWorkspace } from "../db/workspaces.js";
import { getMcpRepoToken } from "./github.js";
import { ensureFreshWorkspaceGitHubHealth } from "./github-health.js";
import { inspectStandaloneLedger, sameBinding, validStandaloneScopes } from "./standalone-runtime.js";

export type McpAccessMode = "read" | "write";

export async function resolveMcpDeveloperBearer(token: string) {
  const stored = await getMcpDeveloperPrincipal(token);
  if (!stored) return null;
  if (config.standalone && !validStandaloneScopes(stored.scopes)) return null;
  return stored;
}

export async function inspectStandaloneMcpConnection(connectionId: string, userId: string, requestId: string) {
  if (!config.standalone || !config.mcpEnabled) return null;
  const connection = await getMcpConnection(connectionId, userId);
  if (!connection?.standaloneSourceId || connection.repositoryId !== null || connection.status !== "active" || connection.revokedAt) return null;
  const owner = await getStandaloneOwner();
  if (!owner || owner.userId !== userId || owner.workspace.id !== connection.workspaceId || !sameBinding(owner.binding, {
    source_id: connection.standaloneSourceId, branch: connection.branch, config_version: connection.configRevision,
  })) return null;
  const inspection = await inspectStandaloneLedger(userId, requestId, owner.binding);
  if (inspection.status !== "ready") return inspection;
  return {
    status: inspection.status,
    connectionId, userId, workspaceId: owner.workspace.id, resource: connection.resource,
    binding: owner.binding, operations: inspection.operations, proposals: inspection.proposals, guide: inspection.guide, headSha: inspection.headSha,
  };
}

export async function resolveStandaloneMcpConnection(connectionId: string, userId: string, requestId: string) {
  const inspection = await inspectStandaloneMcpConnection(connectionId, userId, requestId);
  return inspection?.status === "ready" ? inspection : null;
}

export async function checkMcpConnection(connectionId: string, userId: string, requestId: string, proposals = false): Promise<boolean> {
  if (!config.standalone) return Boolean(await resolveMcpConnectionForUser(connectionId, userId, { accessMode: "read" }));
  const access = await resolveStandaloneMcpConnection(connectionId, userId, requestId);
  return Boolean(access && (!proposals || access.proposals));
}

export interface ResolvedMcpConnection {
  connectionId: string;
  userId: string;
  workspaceId: string;
  repositoryId: string;
  repoId: number;
  fullName: string;
  branch: string;
  configRevision: string;
  resource: string;
  ledger: {
    entry_path: string;
    sidecar_main_path: string;
    sidecar_write_dir: string;
    validated_head_sha: string | null;
  };
  repo: { url: string; token: string };
}

/** One GitHub readiness check for browser status, creation and later authorization. */
export async function resolveHostedMcpTarget(
  userId: string,
  input: { workspaceId?: string; repositoryId?: string; requestId?: string; logger?: FastifyBaseLogger },
) {
  if (config.standalone || config.demo) return null;
  const workspace = await requireOwnerWorkspace(userId);
  if (workspace.storage_kind !== "github" || workspace.integration_status !== "ready"
    || (input.workspaceId !== undefined && workspace.id !== input.workspaceId)) return null;
  if (!await ensureFreshWorkspaceGitHubHealth({
    workspaceId: workspace.id, userId, expectedRepositoryId: input.repositoryId,
    logger: input.logger, requestId: input.requestId,
  })) return null;
  const linked = await getEnabledRepositoryForWorkspace(workspace.id);
  if (!linked || linked.installation.status !== "active"
    || (input.repositoryId !== undefined && linked.repository.id !== input.repositoryId)) return null;
  const ledger = await getLedgerConfig(workspace.id);
  if (
    !ledger || ledger.repository_id !== linked.repository.id || ledger.setup_status !== "completed"
    || ledger.validation_status !== "valid" || !ledger.beancount_entry_path || !ledger.sidecar_main_path || !ledger.sidecar_write_dir
  ) return null;
  const revision = `${ledger.updated_at.toISOString()}:${ledger.validated_head_sha ?? ""}`;
  return {
    workspace, linked, revision,
    ledger: {
      entry_path: ledger.beancount_entry_path,
      sidecar_main_path: ledger.sidecar_main_path,
      sidecar_write_dir: ledger.sidecar_write_dir,
      validated_head_sha: ledger.validated_head_sha,
    },
  };
}

/** Hosted lifecycle and OAuth always require a real GitHub repository. */
export async function resolveMcpConnectionForUser(
  connectionId: string,
  userId: string,
  input: { accessMode: McpAccessMode },
): Promise<ResolvedMcpConnection | null> {
  if (config.standalone || config.demo) return null;
  const connection = await getMcpConnection(connectionId, userId);
  if (!connection?.repositoryId || connection.status !== "active") return null;
  const target = await resolveHostedMcpTarget(userId, {
    workspaceId: connection.workspaceId, repositoryId: connection.repositoryId,
  });
  if (!target || target.revision !== connection.configRevision) return null;
  const { workspace, linked, revision, ledger } = target;

  const token = await getMcpRepoToken({
    workspaceId: workspace.id,
    installationId: linked.installation.installation_id,
    repositoryId: linked.repository.repo_id,
    accessMode: input.accessMode,
  });
  return {
    connectionId: connection.id,
    userId,
    workspaceId: workspace.id,
    repositoryId: linked.repository.id,
    repoId: linked.repository.repo_id,
    fullName: linked.repository.full_name,
    branch: connection.branch,
    configRevision: revision,
    resource: connection.resource,
    ledger,
    repo: { url: `https://github.com/${linked.repository.full_name}.git`, token },
  };
}
