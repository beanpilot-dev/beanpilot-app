import { config } from "../config.js";
import { dropReview, readReview, storeReview } from "../lib/standalone-chat-reviews.js";
import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { getDb } from "./drizzle.js";
import { pendingActions, workflowEvents, workflows } from "./schema.js";

export type WorkflowProtocolMode = "pending_action";
export type WorkflowStatus = "active" | "completed" | "discarded" | "superseded" | "expired" | "failed";
export type PendingActionState = "active" | "claimed" | "applying" | "applied" | "discarded" | "superseded" | "expired" | "failed";

export interface WorkflowRecord {
  id: string;
  conversation_id: string;
  workspace_id: string;
  repository_id: string | null;
  protocol_mode: WorkflowProtocolMode;
  status: WorkflowStatus;
  created_by_run_id: string | null;
  superseded_by_workflow_id: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface PendingActionRecord {
  id: string;
  workflow_id: string;
  conversation_id: string;
  workspace_id: string;
  repository_id: string | null;
  creating_run_id: string | null;
  supersedes_action_id: string | null;
  action_type: string;
  schema_version: string;
  protocol_mode: "pending_action";
  state: PendingActionState;
  idempotency_key: string;
  resolution_idempotency_key: string | null;
  claim_id: string | null;
  claim_attempt: number;
  claimed_by_user_id: string | null;
  opaque_payload: Record<string, unknown>;
  payload_digest: string;
  integrity_digest: string | null;
  display_summary: Record<string, unknown>;
  base_head_sha: string | null;
  result_receipt: Record<string, unknown> | null;
  failure_code: string | null;
  expires_at: string;
  claimed_at: string | null;
  lease_expires_at: string | null;
  reconciliation_required_at: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PendingActionSummary {
  id: string;
  workflow_id: string;
  conversation_id: string;
  state: PendingActionState;
  action_type: string;
  schema_version: string;
  payload_digest: string;
  integrity_digest: string | null;
  display_summary: Record<string, unknown>;
  base_head_sha: string | null;
  metadata?: Record<string, unknown>;
  expires_at: string;
  created_at: string;
  resolved_at: string | null;
}

export interface WorkflowEventRecord {
  id: string;
  workflow_id: string;
  pending_action_id: string | null;
  agent_run_id: string | null;
  sequence: number;
  event_type: string;
  actor_type: string;
  actor_id: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export async function createWorkflow(input: {
  conversationId: string;
  workspaceId: string;
  repositoryId?: string | null;
  protocolMode: WorkflowProtocolMode;
  createdByRunId?: string | null;
  metadata?: Record<string, unknown>;
}): Promise<WorkflowRecord> {
  const rows = await getDb()
    .insert(workflows)
    .values({
      id: uuid().replace(/-/g, ""),
      conversationId: input.conversationId,
      workspaceId: input.workspaceId,
      repositoryId: input.repositoryId ?? null,
      protocolMode: input.protocolMode,
      status: "active",
      createdByRunId: input.createdByRunId ?? null,
      metadata: input.metadata ?? {},
    })
    .returning();
  const workflow = rowToWorkflow(rows[0]);
  await appendWorkflowEvent({
    workflowId: workflow.id,
    agentRunId: input.createdByRunId ?? null,
    eventType: "workflow.created",
    actorType: "system",
    metadata: { protocol_mode: input.protocolMode },
  });
  return workflow;
}

export async function appendWorkflowEvent(input: {
  workflowId: string;
  pendingActionId?: string | null;
  agentRunId?: string | null;
  eventType: string;
  actorType: "system" | "user" | "agent_core" | "srv";
  actorId?: string | null;
  metadata?: Record<string, unknown>;
}): Promise<WorkflowEventRecord> {
  return withSerializableRetry(() => getDb().transaction(
    async (tx) => {
      const sequence = await nextWorkflowEventSequence(tx, input.workflowId);
      const rows = await tx
        .insert(workflowEvents)
        .values({
          id: uuid().replace(/-/g, ""),
          workflowId: input.workflowId,
          pendingActionId: input.pendingActionId ?? null,
          agentRunId: input.agentRunId ?? null,
          sequence,
          eventType: input.eventType,
          actorType: input.actorType,
          actorId: input.actorId ?? null,
          metadata: input.metadata ?? {},
        })
        .returning();
      return rowToWorkflowEvent(rows[0]);
    },
    { isolationLevel: "serializable" },
  ));
}

export async function createPendingAction(input: {
  workflowId: string;
  conversationId: string;
  workspaceId: string;
  repositoryId?: string | null;
  creatingRunId?: string | null;
  supersedesActionId?: string | null;
  actionType: string;
  schemaVersion: string;
  idempotencyKey: string;
  standaloneDigest?: string;
  opaquePayload: Record<string, unknown>;
  integrityDigest?: string | null;
  displaySummary?: Record<string, unknown>;
  baseHeadSha?: string | null;
  expiresAt: Date;
}): Promise<{ action: PendingActionRecord; reused: boolean }> {
  if (config.standalone && !input.standaloneDigest) throw new Error("Sealed review required");
  const payloadDigest = input.standaloneDigest ?? digestObject(input.opaquePayload);
  return withSerializableRetry(() => getDb().transaction(
    async (tx) => {
      const existing = await tx
        .select()
        .from(pendingActions)
        .where(and(
          eq(pendingActions.workflowId, input.workflowId),
          eq(pendingActions.idempotencyKey, input.idempotencyKey),
        ))
        .limit(1);
      if (existing[0]) {
        return { action: rowToPendingAction(existing[0]), reused: true };
      }
      const id = uuid().replace(/-/g, "");
      if (config.standalone) storeReview({ ...input, id, payloadDigest }, input.opaquePayload);
      const rows = await tx
        .insert(pendingActions)
        .values({
          id,
          workflowId: input.workflowId,
          conversationId: input.conversationId,
          workspaceId: input.workspaceId,
          repositoryId: input.repositoryId ?? null,
          creatingRunId: input.creatingRunId ?? null,
          supersedesActionId: input.supersedesActionId ?? null,
          actionType: input.actionType,
          schemaVersion: input.schemaVersion,
          protocolMode: "pending_action",
          state: "active",
          idempotencyKey: input.idempotencyKey,
          opaquePayload: config.standalone ? {} : input.opaquePayload,
          payloadDigest,
          integrityDigest: input.integrityDigest ?? null,
          displaySummary: config.standalone ? {} : input.displaySummary ?? {},
          baseHeadSha: input.baseHeadSha ?? null,
          expiresAt: input.expiresAt,
        })
        .returning();
      const action = rowToPendingAction(rows[0]);
      await insertWorkflowEvent(tx, {
        workflowId: input.workflowId,
        pendingActionId: action.id,
        agentRunId: input.creatingRunId ?? null,
        eventType: "pending_action.created",
        actorType: "agent_core",
        metadata: {
          action_type: input.actionType,
          schema_version: input.schemaVersion,
          payload_digest: payloadDigest,
        },
      });
      return { action, reused: false };
    },
    { isolationLevel: "serializable" },
  ));
}

export async function getPendingAction(id: string): Promise<PendingActionRecord | null> {
  const rows = await getDb().select().from(pendingActions).where(eq(pendingActions.id, id)).limit(1);
  return rows[0] ? rowToPendingAction(rows[0]) : null;
}

export async function listActivePendingActions(conversationId: string): Promise<PendingActionSummary[]> {
  const rows = await getDb()
    .select()
    .from(pendingActions)
    .where(and(
      eq(pendingActions.conversationId, conversationId),
      inArray(pendingActions.state, ["active", "claimed", "applying"]),
      gt(pendingActions.expiresAt, new Date()),
    ))
    .orderBy(desc(pendingActions.createdAt));
  return rows.map(rowToPendingActionSummary);
}

export async function listPendingActionsForWorkflow(input: {
  workflowId: string;
  workspaceId: string;
}): Promise<PendingActionRecord[]> {
  const rows = await getDb()
    .select()
    .from(pendingActions)
    .where(and(
      eq(pendingActions.workflowId, input.workflowId),
      eq(pendingActions.workspaceId, input.workspaceId),
    ))
    .orderBy(asc(pendingActions.createdAt), asc(pendingActions.id));
  return rows.map(rowToPendingAction);
}

export async function listActivePendingActionsForWorkflow(input: {
  workflowId: string;
  workspaceId: string;
}): Promise<PendingActionRecord[]> {
  const rows = await getDb()
    .select()
    .from(pendingActions)
    .where(and(
      eq(pendingActions.workflowId, input.workflowId),
      eq(pendingActions.workspaceId, input.workspaceId),
      inArray(pendingActions.state, ["active", "claimed", "applying"]),
      gt(pendingActions.expiresAt, new Date()),
    ))
    .orderBy(asc(pendingActions.createdAt), asc(pendingActions.id));
  return rows.map(rowToPendingAction);
}

export async function claimPendingAction(input: {
  actionId: string;
  workspaceId: string;
  userId: string;
  resolutionIdempotencyKey: string;
}): Promise<{ status: "claimed" | "in_progress" | "already_resolved" | "not_claimable"; action: PendingActionRecord | null }> {
  const claimId = uuid().replace(/-/g, "");
  const claimedAt = new Date();
  const leaseExpiresAt = new Date(claimedAt.getTime() + 5 * 60 * 1000);
  return withSerializableRetry(() => getDb().transaction(
    async (tx) => {
      const rows = await tx
        .update(pendingActions)
        .set({
          state: "applying",
          claimId,
          claimAttempt: sql`${pendingActions.claimAttempt} + 1`,
          claimedByUserId: input.userId,
          resolutionIdempotencyKey: input.resolutionIdempotencyKey,
          claimedAt,
          leaseExpiresAt,
          reconciliationRequiredAt: null,
          updatedAt: claimedAt,
        })
        .where(and(
          eq(pendingActions.id, input.actionId),
          eq(pendingActions.workspaceId, input.workspaceId),
          eq(pendingActions.state, "active"),
          gt(pendingActions.expiresAt, new Date()),
        ))
        .returning();
      if (rows[0]) {
        const action = rowToPendingAction(rows[0]);
        await insertWorkflowEvent(tx, {
          workflowId: action.workflow_id,
          pendingActionId: action.id,
          eventType: "pending_action.applying_claimed",
          actorType: "user",
          actorId: input.userId,
          metadata: { resolution_idempotency_key: input.resolutionIdempotencyKey, lease_expires_at: leaseExpiresAt.toISOString() },
        });
        return { status: "claimed", action };
      }

      const existingRows = await tx
        .select()
        .from(pendingActions)
        .where(and(eq(pendingActions.id, input.actionId), eq(pendingActions.workspaceId, input.workspaceId)))
        .limit(1);
      const existing = existingRows[0] ? rowToPendingAction(existingRows[0]) : null;
      if (existing?.state === "applying" || existing?.state === "claimed") {
        return { status: "in_progress", action: existing };
      }
      if (existing && existing.resolution_idempotency_key === input.resolutionIdempotencyKey) {
        return { status: "already_resolved", action: existing };
      }
      return { status: existing && isResolvedState(existing.state) ? "already_resolved" : "not_claimable", action: existing };
    },
    { isolationLevel: "serializable" },
  ));
}

/**
 * Return a claim to PENDING only before any request has been dispatched to
 * agent-core.  Once dispatch starts, a timeout can be a successful Git publish
 * and must remain APPLYING until the remote marker is reconciled.
 */
export async function releaseClaimBeforePublish(input: {
  actionId: string;
  workspaceId: string;
  claimId: string;
  reason: string;
}): Promise<PendingActionRecord | null> {
  return transitionApplyingAction({
    ...input,
    state: "active",
    eventType: "pending_action.applying_released_before_publish",
    actorType: "srv",
    metadata: { reason: input.reason },
  });
}

/** Mark an uncertain dispatch without making it retryable. Recovery must later
 * reconcile the remote action-id + plan-digest marker before another publish. */
export async function markClaimReconciliationRequired(input: {
  actionId: string;
  workspaceId: string;
  claimId: string;
  reason: string;
}): Promise<PendingActionRecord | null> {
  return transitionApplyingAction({
    ...input,
    state: "applying",
    eventType: "pending_action.reconciliation_required",
    actorType: "srv",
    metadata: { reason: input.reason },
    reconciliationRequired: true,
  });
}

export async function resolvePendingActionApplied(input: {
  actionId: string;
  workspaceId: string;
  resolutionIdempotencyKey: string;
  claimId: string;
  receipt: Record<string, unknown>;
  updateWorkflowStatus?: boolean;
}): Promise<PendingActionRecord | null> {
  return setPendingActionTerminalState({
    ...input,
    state: "applied",
    workflowStatus: input.updateWorkflowStatus === false ? null : "completed",
    receipt: input.receipt,
    eventType: "pending_action.applied",
    actorType: "agent_core",
  });
}

export async function failClaimedPendingAction(input: {
  actionId: string;
  workspaceId: string;
  resolutionIdempotencyKey: string;
  claimId: string;
  failureCode: string;
  receipt?: Record<string, unknown>;
  updateWorkflowStatus?: boolean;
}): Promise<PendingActionRecord | null> {
  return setPendingActionTerminalState({
    ...input,
    state: "failed",
    workflowStatus: input.updateWorkflowStatus === false ? null : "failed",
    receipt: input.receipt ?? null,
    failureCode: input.failureCode,
    eventType: "pending_action.failed",
    actorType: "srv",
  });
}

export async function failActivePendingAction(input: {
  actionId: string;
  workspaceId: string;
  userId: string;
  resolutionIdempotencyKey: string;
  failureCode: string;
  receipt?: Record<string, unknown>;
  updateWorkflowStatus?: boolean;
}): Promise<PendingActionRecord | null> {
  return setPendingActionTerminalState({
    actionId: input.actionId,
    workspaceId: input.workspaceId,
    resolutionIdempotencyKey: input.resolutionIdempotencyKey,
    state: "failed",
    workflowStatus: input.updateWorkflowStatus === false ? null : "failed",
    receipt: input.receipt ?? null,
    failureCode: input.failureCode,
    eventType: "pending_action.failed",
    actorType: "srv",
    actorId: input.userId,
    activeOnly: true,
  });
}

export async function discardPendingAction(input: {
  actionId: string;
  workspaceId: string;
  userId: string;
  resolutionIdempotencyKey: string;
}): Promise<{ status: "discarded" | "already_resolved" | "not_found"; action: PendingActionRecord | null }> {
  const action = await setPendingActionTerminalState({
    actionId: input.actionId,
    workspaceId: input.workspaceId,
    resolutionIdempotencyKey: input.resolutionIdempotencyKey,
    state: "discarded",
    workflowStatus: "discarded",
    receipt: null,
    eventType: "pending_action.discarded",
    actorType: "user",
    actorId: input.userId,
    activeOnly: true,
  });
  if (action) return { status: "discarded", action };
  const existing = await getPendingAction(input.actionId);
  if (!existing) return { status: "not_found", action: null };
  return { status: "already_resolved", action: existing };
}

export async function supersedePendingAction(input: {
  actionId: string;
  workspaceId: string;
  userId: string;
  resolutionIdempotencyKey: string;
  linkedRunId?: string | null;
}): Promise<{ status: "superseded" | "already_resolved" | "not_found"; action: PendingActionRecord | null }> {
  const action = await setPendingActionTerminalState({
    actionId: input.actionId,
    workspaceId: input.workspaceId,
    resolutionIdempotencyKey: input.resolutionIdempotencyKey,
    state: "superseded",
    workflowStatus: "superseded",
    receipt: input.linkedRunId ? { linked_run_id: input.linkedRunId } : null,
    eventType: "pending_action.superseded",
    actorType: "user",
    actorId: input.userId,
    activeOnly: true,
  });
  if (action) return { status: "superseded", action };
  const existing = await getPendingAction(input.actionId);
  if (!existing) return { status: "not_found", action: null };
  return { status: "already_resolved", action: existing };
}

export async function supersedeActivePendingActionsForWorkflow(input: {
  workflowId: string;
  workspaceId: string;
  userId: string;
  resolutionIdempotencyKey: string;
}): Promise<PendingActionRecord[] | null> {
  return withSerializableRetry(() => getDb().transaction(
    async (tx) => {
      // Lock the whole review before changing any sibling. A confirmation
      // can be waiting for authorization or already publishing in the Agent.
      const scope = and(
        eq(pendingActions.workflowId, input.workflowId),
        eq(pendingActions.workspaceId, input.workspaceId),
      );
      const outstanding = await tx.select({ state: pendingActions.state })
        .from(pendingActions)
        .where(and(scope, inArray(pendingActions.state, ["active", "claimed", "applying"])))
        .orderBy(asc(pendingActions.id))
        .for("update");
      if (outstanding.some(({ state }) => state !== "active")) return null;
      const rows = await tx
        .update(pendingActions)
        .set({
          state: "superseded",
          resolutionIdempotencyKey: input.resolutionIdempotencyKey,
          resolvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(scope, eq(pendingActions.state, "active")))
        .returning();
      const actions = rows.map(rowToPendingAction);
      for (const action of actions) {
        if (config.standalone) dropReview(action.id);
        await insertWorkflowEvent(tx, {
          workflowId: action.workflow_id,
          pendingActionId: action.id,
          eventType: "pending_action.superseded",
          actorType: "user",
          actorId: input.userId,
          metadata: { resolution_idempotency_key: input.resolutionIdempotencyKey },
        });
      }
      if (actions.length > 0) {
        await tx
          .update(workflows)
          .set({ status: "superseded", completedAt: new Date(), updatedAt: new Date() })
          .where(eq(workflows.id, input.workflowId));
      }
      return actions;
    },
    { isolationLevel: "serializable" },
  ));
}

export async function setWorkflowTerminalStatus(input: {
  workflowId: string;
  status: Exclude<WorkflowStatus, "active">;
}): Promise<void> {
  await getDb()
    .update(workflows)
    .set({ status: input.status, completedAt: new Date(), updatedAt: new Date() })
    .where(eq(workflows.id, input.workflowId));
}

export async function expirePendingActions(now = new Date()): Promise<number> {
  const rows = await getDb()
    .update(pendingActions)
    .set({ state: "expired", resolvedAt: now, updatedAt: now })
    .where(and(eq(pendingActions.state, "active"), sql`${pendingActions.expiresAt} <= ${now}`))
    .returning();
  for (const row of rows) {
    if (config.standalone) dropReview(row.id);
    await appendWorkflowEvent({
      workflowId: row.workflowId,
      pendingActionId: row.id,
      eventType: "pending_action.expired",
      actorType: "system",
    });
  }
  return rows.length;
}

export function summarizePendingAction(action: PendingActionRecord): PendingActionSummary {
  const metadata = pendingActionMetadata(action.opaque_payload);
  return {
    id: action.id,
    workflow_id: action.workflow_id,
    conversation_id: action.conversation_id,
    state: action.state,
    action_type: action.action_type,
    schema_version: action.schema_version,
    payload_digest: action.payload_digest,
    integrity_digest: action.integrity_digest,
    display_summary: action.display_summary,
    base_head_sha: action.base_head_sha,
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    expires_at: action.expires_at,
    created_at: action.created_at,
    resolved_at: action.resolved_at,
  };
}

interface PendingActionMetadata extends Record<string, unknown> {
  continue_after_approval?: true;
  continuation_reason?: string;
  next_intent_summary?: string;
}

export function pendingActionMetadata(payload: Record<string, unknown>): PendingActionMetadata {
  const metadata: PendingActionMetadata = {};
  if (payload.continue_after_approval === true) {
    metadata.continue_after_approval = true;
  }
  if (typeof payload.continuation_reason === "string" && payload.continuation_reason.trim()) {
    metadata.continuation_reason = payload.continuation_reason.trim().slice(0, 240);
  }
  if (typeof payload.next_intent_summary === "string" && payload.next_intent_summary.trim()) {
    metadata.next_intent_summary = payload.next_intent_summary.trim().slice(0, 240);
  }
  return metadata;
}

function setPendingActionTerminalState(input: {
  actionId: string;
  workspaceId: string;
  resolutionIdempotencyKey: string;
  state: Exclude<PendingActionState, "active" | "claimed">;
  workflowStatus: WorkflowStatus | null;
  receipt: Record<string, unknown> | null;
  failureCode?: string | null;
  eventType: string;
  actorType: "system" | "user" | "agent_core" | "srv";
  actorId?: string | null;
  activeOnly?: boolean;
  claimId?: string;
}): Promise<PendingActionRecord | null> {
  return withSerializableRetry(() => getDb().transaction(
    async (tx) => {
      const resolvedAt = new Date();
      const receipt = enrichResolutionReceipt(input.receipt, resolvedAt);
      const allowedStates = input.activeOnly ? ["active"] : ["applying", "claimed"];
      const rows = await tx
        .update(pendingActions)
        .set({
          state: input.state,
          resolutionIdempotencyKey: input.resolutionIdempotencyKey,
          resultReceipt: receipt,
          failureCode: input.failureCode ?? null,
          resolvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(
          eq(pendingActions.id, input.actionId),
          eq(pendingActions.workspaceId, input.workspaceId),
          inArray(pendingActions.state, allowedStates),
          ...(input.claimId ? [eq(pendingActions.claimId, input.claimId)] : []),
        ))
        .returning();
      if (!rows[0]) return null;
      const action = rowToPendingAction(rows[0]);
      if (input.workflowStatus) {
        await tx
          .update(workflows)
          .set({ status: input.workflowStatus, completedAt: new Date(), updatedAt: new Date() })
          .where(eq(workflows.id, action.workflow_id));
      }
      await insertWorkflowEvent(tx, {
        workflowId: action.workflow_id,
        pendingActionId: action.id,
        eventType: input.eventType,
        actorType: input.actorType,
        actorId: input.actorId ?? null,
        metadata: {
          resolution_idempotency_key: input.resolutionIdempotencyKey,
          failure_code: input.failureCode ?? null,
        },
      });
      return action;
    },
    { isolationLevel: "serializable" },
  )).then(action => {
    if (config.standalone && action) dropReview(action.id);
    return action;
  });
}

function enrichResolutionReceipt(
  receipt: Record<string, unknown> | null,
  resolvedAt: Date,
): Record<string, unknown> | null {
  if (!receipt || typeof receipt.audit !== "object" || receipt.audit === null) return receipt;
  return {
    ...receipt,
    audit: {
      ...(receipt.audit as Record<string, unknown>),
      resolution_completed_at: resolvedAt.toISOString(),
    },
  };
}

function transitionApplyingAction(input: {
  actionId: string;
  workspaceId: string;
  claimId: string;
  state: "active" | "applying";
  eventType: string;
  actorType: "srv";
  metadata: Record<string, unknown>;
  reconciliationRequired?: boolean;
}): Promise<PendingActionRecord | null> {
  return withSerializableRetry(() => getDb().transaction(async (tx) => {
    const now = new Date();
    const rows = await tx.update(pendingActions).set({
      state: input.state,
      ...(input.state === "active" ? {
        claimId: null,
        claimedByUserId: null,
        claimedAt: null,
        leaseExpiresAt: null,
        reconciliationRequiredAt: null,
      } : {
        reconciliationRequiredAt: input.reconciliationRequired ? now : undefined,
      }),
      updatedAt: now,
    }).where(and(
      eq(pendingActions.id, input.actionId),
      eq(pendingActions.workspaceId, input.workspaceId),
      eq(pendingActions.state, "applying"),
      eq(pendingActions.claimId, input.claimId),
    )).returning();
    if (!rows[0]) return null;
    const action = rowToPendingAction(rows[0]);
    await insertWorkflowEvent(tx, {
      workflowId: action.workflow_id,
      pendingActionId: action.id,
      eventType: input.eventType,
      actorType: input.actorType,
      metadata: input.metadata,
    });
    return action;
  }, { isolationLevel: "serializable" }));
}

async function nextWorkflowEventSequence(tx: any, workflowId: string): Promise<number> {
  const rows = await tx
    .select({ sequence: workflowEvents.sequence })
    .from(workflowEvents)
    .where(eq(workflowEvents.workflowId, workflowId))
    .orderBy(desc(workflowEvents.sequence))
    .limit(1);
  return (rows[0]?.sequence ?? 0) + 1;
}

async function insertWorkflowEvent(
  tx: any,
  input: {
    workflowId: string;
    pendingActionId?: string | null;
    agentRunId?: string | null;
    eventType: string;
    actorType: "system" | "user" | "agent_core" | "srv";
    actorId?: string | null;
    metadata?: Record<string, unknown>;
  },
): Promise<WorkflowEventRecord> {
  const sequence = await nextWorkflowEventSequence(tx, input.workflowId);
  const rows = await tx
    .insert(workflowEvents)
    .values({
      id: uuid().replace(/-/g, ""),
      workflowId: input.workflowId,
      pendingActionId: input.pendingActionId ?? null,
      agentRunId: input.agentRunId ?? null,
      sequence,
      eventType: input.eventType,
      actorType: input.actorType,
      actorId: input.actorId ?? null,
      metadata: input.metadata ?? {},
    })
    .returning();
  return rowToWorkflowEvent(rows[0]);
}

async function withSerializableRetry<T>(operation: () => Promise<T>, attempts = 3): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!isRetryableDatabaseRace(error)) break;
    }
  }
  throw lastError;
}

function digestObject(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (!value || typeof value !== "object") return JSON.stringify(value);
  return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => {
    const objectValue = value as Record<string, unknown>;
    return `${JSON.stringify(key)}:${stableJson(objectValue[key])}`;
  }).join(",")}}`;
}

function isResolvedState(state: PendingActionState): boolean {
  return ["applied", "discarded", "superseded", "expired", "failed"].includes(state);
}

function isRetryableDatabaseRace(error: unknown): boolean {
  const code = nestedErrorCode(error);
  return code === "40001";
}

function nestedErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  if ("code" in error && typeof error.code === "string") return error.code;
  if ("cause" in error) return nestedErrorCode(error.cause);
  return null;
}

function rowToWorkflow(row: typeof workflows.$inferSelect): WorkflowRecord {
  return {
    id: row.id,
    conversation_id: row.conversationId,
    workspace_id: row.workspaceId,
    repository_id: row.repositoryId,
    protocol_mode: row.protocolMode as WorkflowProtocolMode,
    status: row.status as WorkflowStatus,
    created_by_run_id: row.createdByRunId,
    superseded_by_workflow_id: row.supersededByWorkflowId,
    metadata: row.metadata,
    created_at: dateToIso(row.createdAt),
    updated_at: dateToIso(row.updatedAt),
    completed_at: row.completedAt ? dateToIso(row.completedAt) : null,
  };
}

function rowToPendingAction(row: typeof pendingActions.$inferSelect): PendingActionRecord {
  const body = config.standalone && ["active", "applying", "claimed"].includes(row.state)
    ? readReview(row) : undefined;
  return {
    id: row.id,
    workflow_id: row.workflowId,
    conversation_id: row.conversationId,
    workspace_id: row.workspaceId,
    repository_id: row.repositoryId,
    creating_run_id: row.creatingRunId,
    supersedes_action_id: row.supersedesActionId,
    action_type: row.actionType,
    schema_version: row.schemaVersion,
    protocol_mode: row.protocolMode as "pending_action",
    state: row.state as PendingActionState,
    idempotency_key: row.idempotencyKey,
    resolution_idempotency_key: row.resolutionIdempotencyKey,
    claim_id: row.claimId,
    claim_attempt: row.claimAttempt,
    claimed_by_user_id: row.claimedByUserId,
    opaque_payload: body ?? row.opaquePayload,
    payload_digest: row.payloadDigest,
    integrity_digest: row.integrityDigest,
    display_summary: (body?.display as Record<string, unknown> | undefined) ?? row.displaySummary,
    base_head_sha: row.baseHeadSha,
    result_receipt: row.resultReceipt ?? null,
    failure_code: row.failureCode,
    expires_at: dateToIso(row.expiresAt),
    claimed_at: row.claimedAt ? dateToIso(row.claimedAt) : null,
    lease_expires_at: row.leaseExpiresAt ? dateToIso(row.leaseExpiresAt) : null,
    reconciliation_required_at: row.reconciliationRequiredAt ? dateToIso(row.reconciliationRequiredAt) : null,
    resolved_at: row.resolvedAt ? dateToIso(row.resolvedAt) : null,
    created_at: dateToIso(row.createdAt),
    updated_at: dateToIso(row.updatedAt),
  };
}

function rowToPendingActionSummary(row: typeof pendingActions.$inferSelect): PendingActionSummary {
  return summarizePendingAction(rowToPendingAction(row));
}

function rowToWorkflowEvent(row: typeof workflowEvents.$inferSelect): WorkflowEventRecord {
  return {
    id: row.id,
    workflow_id: row.workflowId,
    pending_action_id: row.pendingActionId,
    agent_run_id: row.agentRunId,
    sequence: row.sequence,
    event_type: row.eventType,
    actor_type: row.actorType,
    actor_id: row.actorId,
    metadata: row.metadata,
    created_at: dateToIso(row.createdAt),
  };
}

function dateToIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}
