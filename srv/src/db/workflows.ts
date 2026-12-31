import { config } from "../config.js";
import { dropReview, readReview, storeReview } from "../lib/standalone-chat-reviews.js";
import { projectChatReview, reviewStats, type ChatReviewTarget } from "../services/approval-preview.js";
import { createHash } from "node:crypto";
import { and, asc, desc, eq, getTableColumns, gt, inArray, isNull, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { getDb } from "./drizzle.js";
import { guardChatWrite } from "./agent-runs.js";
import { currentHostedLedger } from "./hosted-ledger.js";
import { enqueueApprovalFollowup } from "./approval-followups.js";
import type { MessageTransaction } from "./conversation-messages.js";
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
  reviewTarget?: ChatReviewTarget;
  opaquePayload: Record<string, unknown>;
  integrityDigest?: string | null;
  displaySummary?: Record<string, unknown>;
  baseHeadSha?: string | null;
  expiresAt: Date;
}): Promise<{ action: PendingActionRecord; reused: boolean }> {
  if (config.standalone && !input.standaloneDigest) throw new Error("Sealed review required");
  const payloadDigest = input.standaloneDigest ?? digestObject(input.opaquePayload);
  const review = input.reviewTarget && input.actionType === "change_set" && input.schemaVersion === "1"
    && input.integrityDigest === input.opaquePayload.digest && typeof input.opaquePayload.expires_at === "string"
    && Date.parse(input.opaquePayload.expires_at) >= input.expiresAt.getTime()
    && projectChatReview(input.opaquePayload, input.displaySummary, input.baseHeadSha, input.reviewTarget);
  const stats = review ? reviewStats(input.actionType, review.operations) : undefined;
  return withSerializableRetry(() => getDb().transaction(
    async (tx) => {
      if (input.creatingRunId) {
        await guardChatWrite(tx, input.creatingRunId, input.conversationId, input.workflowId);
      }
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
      if (config.standalone) storeReview({ ...input, id, payloadDigest }, input.opaquePayload, stats);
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
          reviewManagementId: review ? input.reviewTarget?.managementId : null,
          reviewKind: config.standalone ? null : stats?.kind,
          reviewCounts: config.standalone ? null : stats?.counts,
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

// Route a browser decision without reading the full execution payload.
export async function pendingActionSource(id: string, workspaceId: string) {
  const [source] = await getDb()
    .select({ workflowId: pendingActions.workflowId, conversationId: pendingActions.conversationId })
    .from(pendingActions)
    .where(and(eq(pendingActions.id, id), eq(pendingActions.workspaceId, workspaceId)));
  return source ?? null;
}

export async function getPendingAction(id: string): Promise<PendingActionRecord | null> {
  const rows = await getDb().select().from(pendingActions).where(eq(pendingActions.id, id)).limit(1);
  return rows[0] ? rowToPendingAction(rows[0]) : null;
}

// A caller must project these private rows through visibleTimeline before
// returning them. Inline review verifies the same sealed action as detail.
export async function listActivePendingActions(conversationId: string): Promise<PendingActionRecord[]> {
  const rows = await getDb()
    .select()
    .from(pendingActions)
    .where(and(
      eq(pendingActions.conversationId, conversationId),
      // Publication progress is read separately, without the sealed body.
      config.demo ? inArray(pendingActions.state, ["active", "claimed", "applying"]) : eq(pendingActions.state, "active"),
      gt(pendingActions.expiresAt, new Date()),
    ))
    .orderBy(desc(pendingActions.createdAt));
  return rows.map(row => rowToPendingAction(row));
}

export async function listPendingActionsForWorkflow(input: {
  workflowId: string;
  workspaceId: string;
  includePreview?: boolean;
}): Promise<PendingActionRecord[]> {
  const includePreview = input.includePreview !== false;
  const empty = sql<Record<string, unknown>>`'{}'::jsonb`;
  const rows = await getDb()
    .select({
      ...getTableColumns(pendingActions),
      opaquePayload: includePreview ? pendingActions.opaquePayload : empty,
      displaySummary: includePreview ? pendingActions.displaySummary : empty,
    })
    .from(pendingActions)
    .where(and(
      eq(pendingActions.workflowId, input.workflowId),
      eq(pendingActions.workspaceId, input.workspaceId),
    ))
    .orderBy(asc(pendingActions.createdAt), asc(pendingActions.id));
  return rows.map(row => rowToPendingAction(row, includePreview));
}

// A publication result is durable before conversation rendering. A process
// crash or an unavailable transcript must never undo a verified Git outcome.
export async function listMissingReceipts(limit = 40): Promise<PendingActionRecord[]> {
  const empty = sql<Record<string, unknown>>`'{}'::jsonb`;
  const rows = await getDb().select({
    ...getTableColumns(pendingActions), opaquePayload: empty, displaySummary: empty,
  }).from(pendingActions).where(sql`${pendingActions.receiptPending}`)
    .orderBy(asc(pendingActions.resolvedAt), asc(pendingActions.id)).limit(limit);
  return rows.map(row => rowToPendingAction(row, false));
}

export async function acknowledgeReceipt(tx: Pick<MessageTransaction, "execute">, action: PendingActionRecord) {
  await tx.execute(sql`UPDATE pending_actions SET receipt_pending=false
    WHERE id=${action.id} AND conversation_id=${action.conversation_id}
      AND state=${action.state} AND receipt_pending`);
}

// History displays newest first while batch execution uses creation order.
// Compare the entire set, including digests, with no duplicates or omissions.
export function matchesReviewedMembers(actions: PendingActionRecord[], members: unknown): boolean {
  return sameReviewedMembers(actions, members) && actions.every(action => action.state === "active"
    && !action.reconciliation_required_at && Date.parse(action.expires_at) > Date.now());
}

export function sameReviewedMembers(actions: PendingActionRecord[], members: unknown): boolean {
  if (!actions.length || !Array.isArray(members) || actions.length !== members.length) return false;
  const expected = new Map(actions.map(action => [action.id, action.payload_digest]));
  if (expected.size !== actions.length || actions.some(action => action.workflow_id !== actions[0].workflow_id
    || action.workspace_id !== actions[0].workspace_id || action.conversation_id !== actions[0].conversation_id)) return false;
  for (const member of members) {
    if (!member || typeof member !== "object" || Object.keys(member).length !== 2
      || typeof member.id !== "string" || typeof member.payload_digest !== "string"
      || !member.payload_digest || expected.get(member.id) !== member.payload_digest) return false;
    expected.delete(member.id);
  }
  return expected.size === 0;
}

// A legacy group must still be the entire review when the first claim is
// acquired. Lock in deterministic order for competing confirm/revise/discard.
async function lockReviewedBatch(
  tx: Pick<ReturnType<typeof getDb>, "select">, workflowId: string, workspaceId: string, members: unknown,
): Promise<PendingActionRecord[] | null> {
  const rows = await tx.select().from(pendingActions)
    .where(eq(pendingActions.workflowId, workflowId))
    .orderBy(asc(pendingActions.createdAt), asc(pendingActions.id)).for("update");
  const actions = rows.map(row => rowToPendingAction(row));
  return actions.length > 1 && actions[0].workspace_id === workspaceId && matchesReviewedMembers(actions, members)
    ? actions : null;
}

export async function claimPendingAction(input: {
  batch?: { workflowId: string; members: unknown };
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
      if (input.batch) {
        const batch = await lockReviewedBatch(tx, input.batch.workflowId, input.workspaceId, input.batch.members);
        if (!batch || batch[0].id !== input.actionId) return { status: "not_claimable", action: null };
      }
      const rows = await tx
        .update(pendingActions)
        .set({
          state: "applying",
          claimId,
          claimAttempt: sql`${pendingActions.claimAttempt} + 1`,
          claimedByUserId: input.userId,
          hostedDispatchState: config.demo || config.standalone ? null : "reserved",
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
          isNull(pendingActions.hostedDispatchState),
          isNull(pendingActions.standaloneDispatchedAt),
          isNull(pendingActions.reconciliationRequiredAt),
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

// Persist the handoff before the first byte can reach Core. A lease expiring
// after this point is not evidence that Git rejected the publication.
export async function markHostedDispatch(input: {
  actionId: string; workspaceId: string; claimId: string;
}): Promise<boolean> {
  if (config.standalone || config.demo) return false;
  const { actionId, workspaceId, claimId } = input;
  return getDb().transaction(async tx => {
    const [claim] = await tx.select({
      userId: pendingActions.claimedByUserId, conversationId: pendingActions.conversationId,
    }).from(pendingActions).where(and(
      eq(pendingActions.id, actionId), eq(pendingActions.workspaceId, workspaceId), eq(pendingActions.claimId, claimId),
    ));
    if (!claim?.userId) return false;
    const current = await currentHostedLedger({
      userId: claim.userId, workspaceId, conversationId: claim.conversationId,
    }, tx);
    if (!current?.ledger.management_id) return false;
    // Older, individually verified envelopes predate the metadata projection.
    // Use their original grant, never derive one from current ownership.
    const result = await tx.execute(sql`
      UPDATE pending_actions SET hosted_dispatch_state='sent',updated_at=clock_timestamp(),
        review_management_id=coalesce(review_management_id,opaque_payload #>> '{execution_spec,runtime_binding,management_id}')
       WHERE id=${actionId} AND workspace_id=${workspaceId} AND conversation_id=${claim.conversationId}
         AND claimed_by_user_id=${claim.userId} AND claim_id=${claimId} AND state='applying'
         AND hosted_dispatch_state='reserved' AND standalone_dispatched_at IS NULL AND reconciliation_required_at IS NULL
         AND expires_at>clock_timestamp() AND lease_expires_at>clock_timestamp()
         AND coalesce(review_management_id,opaque_payload #>> '{execution_spec,runtime_binding,management_id}')
           =${current.ledger.management_id}`);
    return result.rowCount === 1;
  });
}

// An expired reservation with a durable pre-dispatch marker cannot have
// reached Core. Recheck that marker while settling, since a dispatcher may
// have raced the initial read. Old claims without the marker stay uncertain.
export async function expireUnsentClaims() {
  if (config.standalone || config.demo) return;
  const pending = await getDb().select({
    actionId: pendingActions.id, workspaceId: pendingActions.workspaceId, claimId: pendingActions.claimId,
    key: pendingActions.resolutionIdempotencyKey,
  }).from(pendingActions)
    .where(and(inArray(pendingActions.state, ["claimed", "applying"]), expiredReservation()))
    .limit(40);
  for (const action of pending) {
    await setPendingActionTerminalState({
      actionId: action.actionId, workspaceId: action.workspaceId, claimId: action.claimId ?? undefined,
      resolutionIdempotencyKey: action.key ?? action.actionId, unsentOnly: true,
      state: "failed", workflowStatus: "failed", eventType: "pending_action.failed", actorType: "srv",
      failureCode: "NOT_DISPATCHED", receipt: { status: "not_published", failure_code: "NOT_DISPATCHED" },
    });
  }
}

function expiredReservation() {
  return and(
    eq(pendingActions.hostedDispatchState, "reserved"), isNull(pendingActions.standaloneDispatchedAt),
    isNull(pendingActions.reconciliationRequiredAt),
    sql`(${pendingActions.leaseExpiresAt} IS NULL OR ${pendingActions.leaseExpiresAt} <= statement_timestamp())`,
  );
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
  verifiedPublication?: boolean;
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

// Local decisions and their transcript are one write. Never hold a message
// transaction open across a call to Core or a Git publication.
type RecordDecision = (actions: PendingActionRecord[], tx: MessageTransaction) => Promise<void>;

export async function discardPendingAction(input: {
  onDecision?: RecordDecision;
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
    onDecision: input.onDecision,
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
  onDecision?: RecordDecision;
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
    onDecision: input.onDecision,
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

export async function resolveReviewedBatch(input: {
  onDecision?: RecordDecision;
  workflowId: string;
  workspaceId: string;
  userId: string;
  resolutionIdempotencyKey: string;
  members: unknown;
} & ({ state: "discarded" | "superseded" } | { state: "failed"; failureCode: string })): Promise<PendingActionRecord[] | null> {
  return withSerializableRetry(() => getDb().transaction(
    async (tx) => {
      const group = await lockReviewedBatch(tx, input.workflowId, input.workspaceId, input.members);
      if (!group) return null;
      const rows = await tx.update(pendingActions)
        .set({
          state: input.state,
          resolutionIdempotencyKey: input.resolutionIdempotencyKey,
          ...(input.state === "failed" ? {
            failureCode: input.failureCode,
            resultReceipt: { status: "not_published", failure_code: input.failureCode },
          } : {}),
          resolvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(inArray(pendingActions.id, group.map(action => action.id)))
        .returning();
      const resolved = new Map(rows.map(row => [row.id, rowToPendingAction(row)]));
      for (const action of group) {
        await insertWorkflowEvent(tx, {
          workflowId: input.workflowId,
          pendingActionId: action.id,
          eventType: `pending_action.${input.state}`,
          actorType: "user",
          actorId: input.userId,
          metadata: { resolution_idempotency_key: input.resolutionIdempotencyKey },
        });
      }
      await tx.update(workflows)
        .set({ status: input.state, completedAt: new Date(), updatedAt: new Date() })
        .where(eq(workflows.id, input.workflowId));
      const ordered = group.map(action => resolved.get(action.id)!);
      await input.onDecision?.(ordered, tx);
      return ordered;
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
    expires_at: action.expires_at,
    created_at: action.created_at,
    resolved_at: action.resolved_at,
  };
}

function setPendingActionTerminalState(input: {
  onDecision?: RecordDecision;
  unsentOnly?: boolean;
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
  verifiedPublication?: boolean;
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
          receiptPending: !config.demo && (input.state === "applied" || input.state === "failed"),
          failureCode: input.failureCode ?? null,
          resolvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(
          eq(pendingActions.id, input.actionId),
          eq(pendingActions.workspaceId, input.workspaceId),
          inArray(pendingActions.state, allowedStates),
          input.unsentOnly ? expiredReservation() : undefined,
          input.activeOnly && input.actorType === "user" ? gt(pendingActions.expiresAt, sql`statement_timestamp()`) : undefined,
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
      if (input.verifiedPublication && input.state === "applied" && input.workflowStatus === "completed") {
        await enqueueApprovalFollowup(tx, action);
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
      await input.onDecision?.([action], tx);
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
        hostedDispatchState: null,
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
      ...(input.state === "active" ? [
        config.demo || config.standalone ? isNull(pendingActions.hostedDispatchState)
          : eq(pendingActions.hostedDispatchState, "reserved"),
        isNull(pendingActions.standaloneDispatchedAt),
        isNull(pendingActions.reconciliationRequiredAt),
      ] : []),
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

export function digestObject(value: unknown): string {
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

function rowToPendingAction(row: typeof pendingActions.$inferSelect, includePreview = true): PendingActionRecord {
  const body = includePreview && config.standalone && ["active", "applying", "claimed"].includes(row.state)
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
