import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import type { DeploymentBinding } from "../services/standalone-runtime.js";
import type { FastifyBaseLogger } from "fastify";
import { logOperationalEvent } from "../lib/logging.js";
import { recordWorkspaceActivity } from "./workspace-activity.js";
import { getDb } from "./drizzle.js";

export async function recordAccess(
  logger: FastifyBaseLogger, userId: string, workspaceId: string, requestId: string,
  outcome: "read_only" | "installed" | "adopted" | "disabled", revision?: string,
) {
  await recordWorkspaceActivity({
    type: "ledger_access", eventKey: "ledger.access:" + randomBytes(16).toString("hex"),
    userId, workspaceId, requestId, revision, outcome,
  }).catch(() => logOperationalEvent(logger, "warn", "workspace.activity.record_failed", {
    request_id: requestId, user_id: userId, workspace_id: workspaceId, activity_type: "ledger_access",
  }));
}

export type AccessVersion = { userId: string; workspaceId: string; version: string };

/** Opaque page revision. All target, actor and management changes retire the
 * underlying nonce, even when two repositories have identical Git histories. */
export function accessReference({ userId, workspaceId, version }: AccessVersion) {
  return createHash("sha256").update(JSON.stringify([userId, workspaceId, version])).digest("hex");
}

export async function ownerAccess(userId: string, workspaceId: string) {
  const result = await getDb().execute<{ management_version: string; management_enabled: boolean }>(sql`
    SELECT w.management_version, w.management_enabled FROM workspaces w
    JOIN workspace_members m ON m.workspace_id=w.id AND m.role='owner'
    WHERE w.id=${workspaceId} AND m.user_id=${userId} AND w.storage_kind IN ('standalone','github')`);
  const row = result.rows[0];
  return row && { userId, workspaceId, version: row.management_version, enabled: row.management_enabled };
}

export async function saveLedgerCheck(
  scope: AccessVersion, repositoryId: string, head: string, validation: "CLEAN" | "BALANCE_ERRORS", started: Date,
) {
  const result = await getDb().execute<{ validated_at: Date | string }>(sql`
    UPDATE workspace_ledger_configs c SET validated_head_sha=${head}, validated_at=clock_timestamp(),
      validation_status=${validation === "CLEAN" ? "valid" : "balance_errors"}, validation_error_code=NULL
    FROM workspaces w WHERE ${ownership(scope)} AND w.id=c.workspace_id
      AND c.repository_id=${repositoryId} AND c.setup_status='completed'
      AND w.integration_status='ready' AND (c.validated_at IS NULL OR c.validated_at <= ${started.toISOString()})
    RETURNING c.validated_at`);
  const timestamp = result.rows[0]?.validated_at;
  return timestamp && new Date(timestamp).toISOString();
}

export async function standaloneAccess(userId: string, binding: DeploymentBinding) {
  const result = await getDb().execute<{ id: string; management_enabled: boolean; management_version: string }>(sql`
    SELECT w.id, w.management_enabled, w.management_version
    FROM workspaces w JOIN standalone_bindings s ON s.workspace_id=w.id
    JOIN workspace_members m ON m.workspace_id=w.id AND m.role='owner' AND m.user_id=s.owner_user_id
    WHERE w.storage_kind='standalone' AND s.owner_user_id=${userId}
      AND s.source_id=${binding.source_id} AND s.branch=${binding.branch}
      AND s.config_version=${binding.config_version}`);
  const row = result.rows[0];
  return row && { userId, workspaceId: row.id, version: row.management_version,
    managementId: row.management_enabled ? row.management_version : null };
}

export async function setupAccess(userId: string, workspaceId: string, repositoryId: string) {
  const result = await getDb().execute<{ management_version: string }>(sql`
    SELECT w.management_version FROM workspaces w
    JOIN workspace_members m ON m.workspace_id=w.id AND m.role='owner'
    JOIN workspace_ledger_configs c ON c.workspace_id=w.id
    WHERE w.id=${workspaceId} AND m.user_id=${userId} AND c.repository_id=${repositoryId}
      AND w.storage_kind='github' AND w.integration_status='setting_up' AND NOT w.management_enabled`);
  const version = result.rows[0]?.management_version;
  return version ? { userId, workspaceId, version } : null;
}

function ownership(scope: AccessVersion) {
  return sql`w.id=${scope.workspaceId} AND w.management_version=${scope.version}
    AND w.storage_kind IN ('standalone','github')
    AND EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id=w.id
      AND m.user_id=${scope.userId} AND m.role='owner')`;
}

function challenge(scope: AccessVersion, nonce: string, digest: string) {
  return createHash("sha256").update(JSON.stringify([
    scope.userId, scope.workspaceId, scope.version, nonce, digest,
  ])).digest("hex");
}

// Only a digest and expiry persist. The nonce authorizes one exact recomputation.
export async function reservePreview(scope: AccessVersion, digest: string) {
  const nonce = randomBytes(32).toString("hex");
  const result = await getDb().execute(sql`
    UPDATE workspaces w SET management_preview_hash=${challenge(scope, nonce, digest)},
      management_preview_expires_at=now()+interval '10 minutes'
    WHERE ${ownership(scope)} AND NOT w.management_enabled RETURNING id`);
  return result.rows.length === 1 ? nonce : null;
}

export async function claimPreview(scope: AccessVersion, nonce: string, digest: string) {
  const version = randomBytes(16).toString("hex");
  const result = await getDb().execute(sql`
    UPDATE workspaces w SET management_preview_hash=NULL, management_preview_expires_at=NULL,
      management_version=${version}
    WHERE ${ownership(scope)} AND NOT w.management_enabled
      AND w.management_preview_hash=${challenge(scope, nonce, digest)}
      AND w.management_preview_expires_at>now() RETURNING id`);
  return result.rows.length === 1 ? { ...scope, version } : null;
}

export async function finishManagement(scope: AccessVersion, layout?: {
  repositoryId: string; entry: string; main: string; directory: string; head: string;
}) {
  return getDb().transaction(async tx => {
    const current = await tx.execute(sql`
      SELECT w.id FROM workspaces w WHERE ${ownership(scope)} AND NOT w.management_enabled
        AND w.management_preview_hash IS NULL AND w.storage_kind=${layout ? "github" : "standalone"}
        AND (w.storage_kind='standalone' OR w.integration_status='ready') FOR UPDATE`);
    if (current.rows.length !== 1) return false;
    if (layout) {
      const updated = await tx.execute(sql`UPDATE workspace_ledger_configs SET
          sidecar_main_path=${layout.main}, sidecar_write_dir=${layout.directory},
          validation_status='valid', validated_at=now(), validated_head_sha=${layout.head}
        WHERE workspace_id=${scope.workspaceId} AND repository_id=${layout.repositoryId}
          AND beancount_entry_path=${layout.entry} AND setup_status='completed' RETURNING workspace_id`);
      if (updated.rows.length !== 1) return false;
    }
    await tx.execute(sql`UPDATE workspaces SET management_enabled=true,
      management_version=replace(gen_random_uuid()::text,'-','') WHERE id=${scope.workspaceId}`);
    return true;
  });
}

// Disabling also cancels an outstanding setup preview. Never delete ledger
// files, conversation bindings, client grants or historical receipts.
export async function disableManagement(scope: AccessVersion) {
  const result = await getDb().execute(sql`
    UPDATE workspaces w SET management_enabled=false,
      management_version=replace(gen_random_uuid()::text,'-',''),
      management_preview_hash=NULL, management_preview_expires_at=NULL
    WHERE ${ownership(scope)} RETURNING id`);
  return result.rows.length === 1;
}
