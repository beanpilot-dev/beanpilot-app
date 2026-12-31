import type { FastifyBaseLogger } from "fastify";
import { config } from "../config.js";
import { getMcpDeveloperPrincipal, getMcpConnection } from "../db/mcp-connections.js";
import { getEnabledRepositoryForWorkspace } from "../db/github.js";
import { currentHostedLedger, validHostedBranch } from "../db/hosted-ledger.js";
import { getStandaloneOwner } from "../db/standalone.js";
import { requireOwnerWorkspace } from "../db/workspaces.js";
import { getMcpRepoToken } from "./github.js";
import { ensureFreshWorkspaceGitHubHealth } from "./github-health.js";
import { inspectStandaloneLedger, sameBinding, validLedgerScopes } from "./standalone-runtime.js";

export type McpAccessMode = "read" | "write";

export async function resolveMcpDeveloperBearer(token: string) {
  const stored = await getMcpDeveloperPrincipal(token);
  if (!stored) return null;
  if (config.standalone && !validLedgerScopes(stored.scopes)) return null;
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
    binding: owner.binding, managementId: inspection.managementId, operations: inspection.operations, proposals: inspection.proposals, guide: inspection.guide, headSha: inspection.headSha,
  };
}

export async function resolveStandaloneMcpConnection(connectionId: string, userId: string, requestId: string) {
  const inspection = await inspectStandaloneMcpConnection(connectionId, userId, requestId);
  return inspection?.status === "ready" ? inspection : null;
}

export async function checkMcpConnection(connectionId: string, userId: string, requestId: string, proposals = false): Promise<boolean> {
  if (!config.standalone) {
    const access = await hostedConnectionAccess(connectionId, userId);
    return Boolean(access && (!proposals || access.ledger.management_id));
  }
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
  managementId: string | null;
  ledger: {
    management_id: string | null;
    entry_path: string;
    sidecar_main_path: string;
    sidecar_write_dir: string;
    validated_head_sha: string | null;
  };
  repo: { url: string; token: string; github_repository_id: string };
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
    || !validHostedBranch(linked.repository.default_branch)
    || (input.repositoryId !== undefined && linked.repository.id !== input.repositoryId)) return null;
  const selected = await currentHostedLedger({ userId, workspaceId: workspace.id });
  if (!selected || selected.repositoryId !== linked.repository.id || selected.branch !== linked.repository.default_branch) return null;
  return {
    workspace, linked, revision: selected.readRevision, defaultBranch: selected.branch,
    ledger: selected.ledger, managementVersion: selected.managementVersion,
  };
}

export async function hostedConnectionAccess(connectionId: string, userId: string) {
  if (config.standalone || config.demo) return null;
  const connection = await getMcpConnection(connectionId, userId);
  if (!connection?.repositoryId || connection.status !== "active" || !validHostedBranch(connection.branch)) return null;
  const target = await resolveHostedMcpTarget(userId, {
    workspaceId: connection.workspaceId, repositoryId: connection.repositoryId,
  });
  if (!target || target.revision !== connection.configRevision) return null;
  // A branch selected independently by a client has no owner-approved write area.
  const ledger = connection.branch === target.defaultBranch ? target.ledger : {
    ...target.ledger, management_id: null, sidecar_main_path: "", sidecar_write_dir: "",
  };
  return { ...target, connection, ledger };
}

export async function resolveMcpConnectionForUser(
  connectionId: string, userId: string,
  input: { accessMode: McpAccessMode; approvedVersion?: string | null },
): Promise<ResolvedMcpConnection | null> {
  const target = await hostedConnectionAccess(connectionId, userId);
  if (!target) return null;
  const { workspace, linked, revision, ledger, connection } = target;
  if (input.accessMode === "write" && (!ledger.management_id || ledger.management_id !== input.approvedVersion)) return null;
  const token = await getMcpRepoToken({
    workspaceId: workspace.id, userId,
    installationId: linked.installation.installation_id,
    repositoryId: linked.repository.repo_id,
    publication: input.accessMode === "write" ? { purpose: "ledger", version: target.managementVersion } : undefined,
  });
  const current = await hostedConnectionAccess(connectionId, userId);
  if (!current || current.managementVersion !== target.managementVersion || current.revision !== revision
    || current.connection.branch !== connection.branch || current.ledger.management_id !== ledger.management_id) return null;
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
    ledger, managementId: ledger.management_id,
    repo: {
      url: `https://github.com/${linked.repository.full_name}.git`, token,
      github_repository_id: String(linked.repository.repo_id),
    },
  };
}
