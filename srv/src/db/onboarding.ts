import { and, desc, eq, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { getDb } from "./drizzle.js";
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

function rowToLedgerConfig(row: typeof workspaceLedgerConfigs.$inferSelect): WorkspaceLedgerConfig {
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

export async function ensureLedgerConfig(input: {
  workspaceId: string;
  repositoryId: string;
}): Promise<WorkspaceLedgerConfig> {
  const db = getDb();
  const rows = await db
    .insert(workspaceLedgerConfigs)
    .values({
      workspaceId: input.workspaceId,
      repositoryId: input.repositoryId,
      setupStatus: "active",
    })
    .onConflictDoUpdate({
      target: workspaceLedgerConfigs.workspaceId,
      set: {
        repositoryId: input.repositoryId,
        beancountEntryPath: sql`CASE WHEN ${workspaceLedgerConfigs.repositoryId} <> ${input.repositoryId} THEN NULL ELSE ${workspaceLedgerConfigs.beancountEntryPath} END`,
        sidecarMainPath: sql`CASE WHEN ${workspaceLedgerConfigs.repositoryId} <> ${input.repositoryId} THEN NULL ELSE ${workspaceLedgerConfigs.sidecarMainPath} END`,
        sidecarWriteDir: sql`CASE WHEN ${workspaceLedgerConfigs.repositoryId} <> ${input.repositoryId} THEN NULL ELSE ${workspaceLedgerConfigs.sidecarWriteDir} END`,
        setupStatus: sql`CASE WHEN ${workspaceLedgerConfigs.repositoryId} <> ${input.repositoryId} THEN 'active' ELSE ${workspaceLedgerConfigs.setupStatus} END`,
        validationStatus: sql`CASE WHEN ${workspaceLedgerConfigs.repositoryId} <> ${input.repositoryId} THEN NULL ELSE ${workspaceLedgerConfigs.validationStatus} END`,
        validatedHeadSha: sql`CASE WHEN ${workspaceLedgerConfigs.repositoryId} <> ${input.repositoryId} THEN NULL ELSE ${workspaceLedgerConfigs.validatedHeadSha} END`,
        validationErrorCode: sql`CASE WHEN ${workspaceLedgerConfigs.repositoryId} <> ${input.repositoryId} THEN NULL ELSE ${workspaceLedgerConfigs.validationErrorCode} END`,
        validatedAt: sql`CASE WHEN ${workspaceLedgerConfigs.repositoryId} <> ${input.repositoryId} THEN NULL ELSE ${workspaceLedgerConfigs.validatedAt} END`,
        updatedAt: sql`NOW()`,
      },
    })
    .returning();
  return rowToLedgerConfig(rows[0]);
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
  workspaceId: string;
  repositoryId: string;
}): Promise<LedgerSetupAttempt> {
  const existing = await getActiveSetupAttempt(input.workspaceId);
  if (existing) return existing;

  const db = getDb();
  const id = uuid().replace(/-/g, "");
  const rows = await db
    .insert(ledgerSetupAttempts)
    .values({
      id,
      workspaceId: input.workspaceId,
      repositoryId: input.repositoryId,
      status: "active",
      stage: "needs_discovery",
    })
    .returning();
  return rowToSetupAttempt(rows[0]);
}

export async function updateSetupDiscovery(input: {
  attemptId: string;
  stage: string;
  headSha?: string | null;
  selectedEntryPath?: string | null;
  sidecarMainPath?: string | null;
  sidecarWriteDir?: string | null;
  result: Record<string, unknown>;
  errorCode?: string | null;
}): Promise<LedgerSetupAttempt> {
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
      lastErrorCode: input.errorCode ?? null,
      updatedAt: sql`NOW()`,
    })
    .where(eq(ledgerSetupAttempts.id, input.attemptId))
    .returning();
  return rowToSetupAttempt(rows[0]);
}

export async function updateSetupPreview(input: {
  attemptId: string;
  stage: string;
  headSha?: string | null;
  selectedEntryPath?: string | null;
  sidecarMainPath?: string | null;
  sidecarWriteDir?: string | null;
  result: Record<string, unknown>;
  errorCode?: string | null;
}): Promise<LedgerSetupAttempt> {
  const db = getDb();
  const rows = await db
    .update(ledgerSetupAttempts)
    .set({
      stage: input.stage,
      expectedHeadSha: input.headSha ?? null,
      selectedEntryPath: input.selectedEntryPath ?? sql`${ledgerSetupAttempts.selectedEntryPath}`,
      sidecarMainPath: input.sidecarMainPath ?? sql`${ledgerSetupAttempts.sidecarMainPath}`,
      sidecarWriteDir: input.sidecarWriteDir ?? sql`${ledgerSetupAttempts.sidecarWriteDir}`,
      previewResult: input.result,
      lastErrorCode: input.errorCode ?? null,
      updatedAt: sql`NOW()`,
    })
    .where(eq(ledgerSetupAttempts.id, input.attemptId))
    .returning();
  return rowToSetupAttempt(rows[0]);
}

export async function completeSetup(input: {
  workspaceId: string;
  attemptId: string;
  repositoryId: string;
  entryPath: string;
  sidecarMainPath: string;
  sidecarWriteDir: string;
  validatedHeadSha: string;
}): Promise<void> {
  const db = getDb();
  await db.transaction(async (tx) => {
    await tx
      .update(ledgerSetupAttempts)
      .set({
        status: "completed",
        stage: "ready",
        selectedEntryPath: input.entryPath,
        sidecarMainPath: input.sidecarMainPath,
        sidecarWriteDir: input.sidecarWriteDir,
        validatedHeadSha: input.validatedHeadSha,
        completedAt: sql`NOW()`,
        updatedAt: sql`NOW()`,
      })
      .where(eq(ledgerSetupAttempts.id, input.attemptId));

    await tx
      .insert(workspaceLedgerConfigs)
      .values({
        workspaceId: input.workspaceId,
        repositoryId: input.repositoryId,
        beancountEntryPath: input.entryPath,
        sidecarMainPath: input.sidecarMainPath,
        sidecarWriteDir: input.sidecarWriteDir,
        setupStatus: "completed",
        validationStatus: "valid",
        validatedHeadSha: input.validatedHeadSha,
        validatedAt: sql`NOW()`,
      })
      .onConflictDoUpdate({
        target: workspaceLedgerConfigs.workspaceId,
        set: {
          repositoryId: input.repositoryId,
          beancountEntryPath: input.entryPath,
          sidecarMainPath: input.sidecarMainPath,
          sidecarWriteDir: input.sidecarWriteDir,
          setupStatus: "completed",
          validationStatus: "valid",
          validatedHeadSha: input.validatedHeadSha,
          validationErrorCode: null,
          validatedAt: sql`NOW()`,
          updatedAt: sql`NOW()`,
        },
      });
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
