import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { config } from "../config.js";
import { getDb } from "./drizzle.js";

type Transaction = Pick<ReturnType<typeof getDb>, "execute">;

type LedgerRow = {
  workspace_id: string;
  management_enabled: boolean;
  management_version: string;
  contents: string | null;
  user_permission: string | null;
  read_revision: string | null;
  validation_status: string;
  repository_id: string;
  repo_id: string;
  full_name: string;
  branch: string | null;
  entry_path: string | null;
  sidecar_main_path: string | null;
  sidecar_write_dir: string | null;
  validated_head_sha: string | null;
  hosted_binding_id: string | null;
};

// A single snapshot ties the owner's selected GitHub repository to its
// validated layout. During creation or model selection, hold it until commit.
// The digest stays in srv. Renames, token rotation and new commits preserve it.
export async function currentHostedLedger(
  input: { userId: string; workspaceId?: string; conversationId?: string | null; requireFreshHealth?: boolean },
  tx?: Transaction,
) {
  if (config.standalone || config.demo) return null;
  const { userId, workspaceId, conversationId } = input;
  const result = await (tx ?? getDb()).execute<LedgerRow>(sql`
    SELECT w.id AS workspace_id, w.management_enabled, w.management_version,
      c.read_revision, c.validation_status, i.permissions->>'contents' AS contents, i.user_permission, r.id AS repository_id, r.repo_id::text, r.full_name, r.default_branch AS branch,
      c.beancount_entry_path AS entry_path, c.sidecar_main_path, c.sidecar_write_dir, c.validated_head_sha,
      ${conversationId != null ? sql`v.hosted_binding_id` : sql`NULL AS hosted_binding_id`}
    FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id
    JOIN workspace_ledger_configs c ON c.workspace_id=w.id
    JOIN github_repositories r ON r.id=c.repository_id AND r.workspace_id=w.id
    JOIN github_installations i ON i.id=r.installation_id AND i.workspace_id=w.id
    ${conversationId != null ? sql`JOIN conversations v ON v.workspace_id=w.id AND v.user_id=m.user_id
      AND v.id=${conversationId} AND v.standalone_binding_id IS NULL` : sql``}
    WHERE m.user_id=${userId} AND m.role='owner'
      ${workspaceId !== undefined ? sql`AND w.id=${workspaceId}` : sql``}
      AND w.storage_kind='github' AND w.integration_status='ready'
      AND c.setup_status='completed' AND c.validation_status IN ('valid','balance_errors')
      AND r.enabled_status='enabled' AND r.repo_id>0 AND i.status='active' AND i.installation_id>0
      ${input.requireFreshHealth ? sql`AND i.last_check_status='healthy'
        AND i.last_checked_at > now()-interval '5 minutes' AND i.last_checked_at <= now()` : sql``}
      AND i.user_permission IN ('read','write') AND i.permissions->>'contents' IN ('read','write')
      AND EXISTS (SELECT 1 FROM github_identities g WHERE g.user_id=m.user_id
        AND g.github_user_id=i.authorized_github_user_id AND g.verification_id IS NOT NULL)
    ${tx ? sql`FOR SHARE` : sql``}`);
  const row = result.rows[0];
  if (!row || result.rows.length !== 1 || !row.entry_path?.trim() || !validHostedBranch(row.branch)) return null;

  const bindingId = createHash("sha256").update(JSON.stringify([
    "github:v2", userId, row.workspace_id, row.repo_id, row.branch, row.entry_path,
  ])).digest("hex");
  if (conversationId != null && row.hosted_binding_id !== bindingId) return null;
  const writeAvailable = row.contents === "write" && row.user_permission === "write";
  const managed = row.management_enabled && writeAvailable
    && Boolean(row.sidecar_main_path?.trim() && row.sidecar_write_dir?.trim());
  return {
    bindingId, readRevision: row.read_revision ?? bindingId,
    managementVersion: row.management_version, writeAvailable,
    validation: row.validation_status,
    workspaceId: row.workspace_id,
    repositoryId: row.repository_id,
    githubRepositoryId: row.repo_id, repository: row.full_name,
    branch: row.branch,
    ledger: {
      entry_path: row.entry_path,
      management_id: managed ? row.management_version : null,
      sidecar_main_path: managed ? row.sidecar_main_path! : "",
      sidecar_write_dir: managed ? row.sidecar_write_dir! : "",
      validated_head_sha: row.validated_head_sha,
    },
  };
}

// Require the plain branch name from GitHub. Never substitute "main" for
// missing metadata or let a ref prefix alias another branch in Core.
export function validHostedBranch(branch: unknown): branch is string {
  return typeof branch === "string" && /^[^\x00-\x20\x7f~^:?*\[\]\\]{1,255}$/.test(branch)
    && !/^(?:-|refs\/|heads\/|HEAD$|@$)|\.\.|@\{|\.$/.test(branch)
    && branch.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".lock"));
}
