import { and, desc, eq, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { getDb } from "./drizzle.js";
import type { AccessVersion } from "./ledger-access.js";
import { ledgerSetupAttempts, workspaceLedgerConfigs } from "./schema.js";

export type LedgerSetupAttemptStatus =
  | "active"
  | "completed"
  | "cancelled"
  | "abandoned"
  | "failed"
  | "stale";

export interface WorkspaceLedgerConfig {
  workspace_id: string;
  repository_id: string;
  beancount_entry_path: string | null;
  sidecar_main_path: string | null;
  sidecar_write_dir: string | null;
  setup_status: string;
  validation_status: string | null;
  validated_head_sha: string | null;
  validation_error_code: string | null;
  validated_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface LedgerSetupAttempt {
  id: string;
  workspace_id: string;
  repository_id: string;
  status: LedgerSetupAttemptStatus;
  stage: string;
  selected_entry_path: string | null;
  sidecar_main_path: string | null;
  sidecar_write_dir: string | null;
  expected_head_sha: string | null;
  validated_head_sha: string | null;
  last_error_code: string | null;
  discovery_result: Record<string, unknown> | null;
  preview_result: Record<string, unknown> | null;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
}

export function rowToLedgerConfig(row: typeof workspaceLedgerConfigs.$inferSelect): WorkspaceLedgerConfig {
  return {
    workspace_id: row.workspaceId,
    repository_id: row.repositoryId,
    beancount_entry_path: row.beancountEntryPath,
    sidecar_main_path: row.sidecarMainPath,
    sidecar_write_dir: row.sidecarWriteDir,
    setup_status: row.setupStatus,
    validation_status: row.validationStatus,
    validated_head_sha: row.validatedHeadSha,
    validation_error_code: row.validationErrorCode,
    validated_at: row.validatedAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

function rowToSetupAttempt(row: typeof ledgerSetupAttempts.$inferSelect): LedgerSetupAttempt {
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    repository_id: row.repositoryId,
    status: row.status as LedgerSetupAttemptStatus,
    stage: row.stage,
    selected_entry_path: row.selectedEntryPath,
    sidecar_main_path: row.sidecarMainPath,
    sidecar_write_dir: row.sidecarWriteDir,
    expected_head_sha: row.expectedHeadSha,
    validated_head_sha: row.validatedHeadSha,
    last_error_code: row.lastErrorCode,
    discovery_result: row.discoveryResult,
    preview_result: row.previewResult,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    completed_at: row.completedAt,
  };
}

type SetupTransaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];
type SetupTarget = { workspaceId: string; repositoryId: string };

async function startSetupAttempt(tx: SetupTransaction, target: SetupTarget): Promise<LedgerSetupAttempt> {
  const [row] = await tx.insert(ledgerSetupAttempts).values({
    id: uuid().replace(/-/g, ""), ...target, status: "active", stage: "needs_discovery",
  }).returning();
  return rowToSetupAttempt(row);
}

/** A verified GitHub callback always starts a fresh setup, even on the same
 * repository. A previous branch, entry, preview or write grant cannot carry over. */
export async function beginLedgerSetup(tx: SetupTransaction, target: SetupTarget): Promise<LedgerSetupAttempt> {
  await tx.insert(workspaceLedgerConfigs).values({ ...target, setupStatus: "active" })
    .onConflictDoUpdate({
      target: workspaceLedgerConfigs.workspaceId,
      set: {
        repositoryId: target.repositoryId, setupStatus: "active", readRevision: null,
        beancountEntryPath: null, sidecarMainPath: null, sidecarWriteDir: null,
        validationStatus: null, validatedHeadSha: null, validationErrorCode: null,
        validatedAt: null, updatedAt: sql`clock_timestamp()`,
      },
    });
  await tx.update(ledgerSetupAttempts).set({ status: "cancelled", updatedAt: sql`NOW()` })
    .where(and(eq(ledgerSetupAttempts.workspaceId, target.workspaceId), eq(ledgerSetupAttempts.status, "active")));
  return startSetupAttempt(tx, target);
}

export async function getLedgerConfig(workspaceId: string): Promise<WorkspaceLedgerConfig | null> {
  const db = getDb();
  const row = await db.query.workspaceLedgerConfigs.findFirst({
    where: eq(workspaceLedgerConfigs.workspaceId, workspaceId),
  });
  return row ? rowToLedgerConfig(row) : null;
}

export async function getActiveSetupAttempt(workspaceId: string): Promise<LedgerSetupAttempt | null> {
  const db = getDb();
  const row = await db.query.ledgerSetupAttempts.findFirst({
    where: and(eq(ledgerSetupAttempts.workspaceId, workspaceId), eq(ledgerSetupAttempts.status, "active")),
    orderBy: desc(ledgerSetupAttempts.createdAt),
  });
  return row ? rowToSetupAttempt(row) : null;
}

export async function getOrCreateActiveSetupAttempt(input: {
  scope: AccessVersion;
  repositoryId: string;
}): Promise<LedgerSetupAttempt | null> {
  const { workspaceId, userId, version } = input.scope;
  const { repositoryId } = input;
  return getDb().transaction(async tx => {
    // A redirect and a second tab can discover the same ledger concurrently.
    // Even a switch back to the original repository must retire old previews.
    const current = await tx.execute(sql`SELECT 1 FROM workspace_ledger_configs c
      JOIN workspaces w ON w.id=c.workspace_id
      JOIN workspace_members m ON m.workspace_id=w.id AND m.role='owner'
      WHERE c.workspace_id=${workspaceId} AND c.repository_id=${repositoryId}
        AND m.user_id=${userId} AND w.management_version=${version}
        AND w.integration_status='setting_up' AND w.storage_kind='github' FOR UPDATE OF w,c`);
    if (!current.rows.length) return null;
    const active = and(eq(ledgerSetupAttempts.workspaceId, workspaceId), eq(ledgerSetupAttempts.status, "active"));
    const existing = await tx.query.ledgerSetupAttempts.findFirst({ where: active });
    if (existing?.repositoryId === repositoryId) return rowToSetupAttempt(existing);
    if (existing) await tx.update(ledgerSetupAttempts).set({ status: "cancelled", updatedAt: sql`NOW()` }).where(active);
    return startSetupAttempt(tx, { workspaceId, repositoryId });
  });
}

// Never persist an old Core response after reset, replacement or a grant change.
function matchesActiveAttempt({ scope, attemptId }: { scope: AccessVersion; attemptId: string }) {
  return and(
    eq(ledgerSetupAttempts.id, attemptId),
    eq(ledgerSetupAttempts.status, "active"),
    eq(ledgerSetupAttempts.workspaceId, scope.workspaceId),
    sql`EXISTS (SELECT 1 FROM workspaces w
      JOIN workspace_members m ON m.workspace_id=w.id AND m.role='owner'
      JOIN workspace_ledger_configs c ON c.workspace_id=w.id
      WHERE w.id=${scope.workspaceId} AND m.user_id=${scope.userId}
        AND w.storage_kind='github' AND w.integration_status='setting_up'
        AND w.management_version=${scope.version} AND c.repository_id=${ledgerSetupAttempts.repositoryId})`,
  );
}

export async function updateSetupDiscovery(input: {
  scope: AccessVersion;
  attemptId: string;
  stage: string;
  headSha?: string | null;
  selectedEntryPath?: string | null;
  sidecarMainPath?: string | null;
  sidecarWriteDir?: string | null;
  result: Record<string, unknown>;
  errorCode?: string | null;
}): Promise<LedgerSetupAttempt | null> {
  const db = getDb();
  const rows = await db
    .update(ledgerSetupAttempts)
    .set({
      stage: input.stage,
      expectedHeadSha: input.headSha ?? null,
      selectedEntryPath: input.selectedEntryPath ?? null,
      sidecarMainPath: input.sidecarMainPath ?? null,
      sidecarWriteDir: input.sidecarWriteDir ?? null,
      discoveryResult: input.result,
      previewResult: null,
      lastErrorCode: input.errorCode ?? null,
      updatedAt: sql`NOW()`,
    })
    .where(matchesActiveAttempt(input))
    .returning();
  return rows[0] ? rowToSetupAttempt(rows[0]) : null;
}

export async function updateSetupPreview(input: {
  scope: AccessVersion;
  attemptId: string;
  stage: string;
  headSha?: string | null;
  selectedEntryPath?: string | null;
  result: Record<string, unknown>;
  errorCode?: string | null;
}): Promise<LedgerSetupAttempt | null> {
  const db = getDb();
  const rows = await db
    .update(ledgerSetupAttempts)
    .set({
      stage: input.stage,
      expectedHeadSha: input.headSha ?? null,
      selectedEntryPath: input.selectedEntryPath ?? sql`${ledgerSetupAttempts.selectedEntryPath}`,
      sidecarMainPath: null,
      sidecarWriteDir: null,
      previewResult: input.result,
      lastErrorCode: input.errorCode ?? null,
      updatedAt: sql`NOW()`,
    })
    .where(matchesActiveAttempt(input))
    .returning();
  return rows[0] ? rowToSetupAttempt(rows[0]) : null;
}

export async function completeSetup(input: {
  workspaceId: string;
  attemptId: string;
  repositoryId: string;
  entryPath: string;
  operation: "select_entry" | "initialize_ledger";
  validatedHeadSha: string;
  validation?: "valid" | "balance_errors";
  version: string;
  userId: string;
}): Promise<boolean> {
  const db = getDb();
  return db.transaction(async (tx) => {
    const locked = await tx.execute(sql`
      SELECT w.id FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id AND m.role='owner'
      JOIN workspace_ledger_configs c ON c.workspace_id=w.id
      JOIN github_repositories r ON r.id=c.repository_id AND r.workspace_id=w.id
      JOIN github_installations i ON i.id=r.installation_id AND i.workspace_id=w.id
      WHERE w.id=${input.workspaceId} AND w.integration_status='setting_up' AND w.storage_kind='github'
        AND m.user_id=${input.userId} AND w.management_version=${input.version} AND NOT w.management_enabled
        AND c.repository_id=${input.repositoryId} AND r.enabled_status='enabled' AND i.status='active'
        AND i.last_check_status='healthy' AND i.last_checked_at > now()-interval '5 minutes'
        AND (${input.operation === "select_entry"} OR (i.user_permission='write' AND i.permissions->>'contents'='write'))
      FOR UPDATE`);
    if (locked.rows.length !== 1) return false;
    const updated = await tx
      .update(ledgerSetupAttempts)
      .set({
        status: "completed",
        stage: "ready",
        selectedEntryPath: input.entryPath,
        sidecarMainPath: null,
        sidecarWriteDir: null,
        validatedHeadSha: input.validatedHeadSha,
        completedAt: sql`NOW()`,
        updatedAt: sql`NOW()`,
      })
      .where(and(eq(ledgerSetupAttempts.id, input.attemptId), eq(ledgerSetupAttempts.status, "active"),
        eq(ledgerSetupAttempts.workspaceId, input.workspaceId), eq(ledgerSetupAttempts.repositoryId, input.repositoryId)))
      .returning({ id: ledgerSetupAttempts.id });
    if (!updated.length) return false;

    await tx
      .insert(workspaceLedgerConfigs)
      .values({
        workspaceId: input.workspaceId,
        repositoryId: input.repositoryId,
        beancountEntryPath: input.entryPath,
        sidecarMainPath: null,
        sidecarWriteDir: null,
        setupStatus: "completed",
        validationStatus: input.validation ?? "valid",
        validatedHeadSha: input.validatedHeadSha,
        validatedAt: sql`NOW()`,
      })
      .onConflictDoUpdate({
        target: workspaceLedgerConfigs.workspaceId,
        set: {
          repositoryId: input.repositoryId,
          beancountEntryPath: input.entryPath,
          sidecarMainPath: null,
          sidecarWriteDir: null,
          setupStatus: "completed",
          validationStatus: input.validation ?? "valid",
          validatedHeadSha: input.validatedHeadSha,
          validationErrorCode: null,
          validatedAt: sql`NOW()`,
          updatedAt: sql`NOW()`,
        },
      });
    await tx.execute(sql`UPDATE workspaces SET integration_status='ready', integration_status_reason=NULL,
      updated_at=now(), management_enabled=false,
      management_version=replace(gen_random_uuid()::text,'-',''),
      management_preview_hash=NULL, management_preview_expires_at=NULL WHERE id=${input.workspaceId}`);
    return true;
  });
}

export async function markSetupAttemptStatus(input: {
  workspaceId: string;
  status: LedgerSetupAttemptStatus;
  reason?: string | null;
}): Promise<void> {
  const db = getDb();
  await db
    .update(ledgerSetupAttempts)
    .set({
      status: input.status,
      lastErrorCode: input.reason ?? null,
      updatedAt: sql`NOW()`,
    })
    .where(and(eq(ledgerSetupAttempts.workspaceId, input.workspaceId), eq(ledgerSetupAttempts.status, "active")));
  await db
    .update(workspaceLedgerConfigs)
    .set({
      setupStatus: input.status,
      validationErrorCode: input.reason ?? null,
      updatedAt: sql`NOW()`,
    })
    .where(eq(workspaceLedgerConfigs.workspaceId, input.workspaceId));
}

export async function cancelActiveSetup(workspaceId: string, userId: string, version: string) {
  return getDb().transaction(async tx => {
    const changed = await tx.execute(sql`
      UPDATE workspaces w SET integration_status='failed', integration_status_reason='user_cancelled', updated_at=now()
      WHERE w.id=${workspaceId} AND w.storage_kind='github' AND w.integration_status='setting_up'
        AND w.management_version=${version} AND EXISTS(SELECT 1 FROM workspace_members m WHERE m.workspace_id=w.id AND m.user_id=${userId} AND m.role='owner')
      RETURNING w.id`);
    if (changed.rows.length !== 1) return false;
    await tx.execute(sql`UPDATE ledger_setup_attempts SET status='cancelled', updated_at=now()
      WHERE workspace_id=${workspaceId} AND status='active'`);
    await tx.execute(sql`UPDATE workspace_ledger_configs SET setup_status='cancelled', updated_at=now()
      WHERE workspace_id=${workspaceId} AND setup_status<>'completed'`);
    return true;
  });
}
