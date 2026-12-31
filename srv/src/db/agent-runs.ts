import { config } from "../config.js";
import { retainBody } from "../lib/standalone-chat-memory.js";
import { guardChatSelection, type ChatSelection } from "../services/model-policy.js";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { getDb } from "./drizzle.js";
import { agentRunActivities, agentRuns, conversationMessages } from "./schema.js";
import { ConversationBlock, ConversationMessageRecord, ConversationRole } from "./conversation-messages.js";

export type AgentRunStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface AgentRunRecord {
  id: string;
  conversation_id: string;
  workflow_id: string | null;
  triggering_message_id: string | null;
  triggering_action_id: string | null;
  final_assistant_message_id: string | null;
  status: AgentRunStatus;
  phase: string | null;
  client_request_id: string | null;
  request_id: string | null;
  agent_version: string | null;
  prompt_version: string | null;
  context_manifest: Record<string, unknown>;
  failure_code: string | null;
  failure_message: string | null;
  failure_metadata: Record<string, unknown>;
  started_at: string | null;
  ended_at: string | null;
  created_at: string;
  updated_at: string;
}

export type AgentActivityVisibility = "internal" | "timeline" | "details";

export interface AgentRunActivityInput {
  runId: string;
  eventId: string;
  sequence: number;
  category: string;
  state: string;
  phase?: string | null;
  actor?: string | null;
  taskIdentifier?: string | null;
  visibility: AgentActivityVisibility;
  displayKey?: string | null;
  displayArgs?: Record<string, unknown>;
  safeDetailSummary?: string | null;
}

export interface AgentRunActivityRecord {
  id: string;
  run_id: string;
  event_id: string;
  sequence: number;
  category: string;
  state: string;
  phase: string | null;
  actor: string | null;
  task_identifier: string | null;
  visibility: AgentActivityVisibility;
  display_key: string | null;
  display_args: Record<string, unknown>;
  safe_detail_summary: string | null;
  created_at: string;
  updated_at: string;
}

export async function getRunByClientRequest(input: {
  conversationId: string;
  clientRequestId: string;
}): Promise<AgentRunRecord | null> {
  const rows = await getDb()
    .select()
    .from(agentRuns)
    .where(and(
      eq(agentRuns.conversationId, input.conversationId),
      eq(agentRuns.clientRequestId, input.clientRequestId),
    ))
    .limit(1);
  return rows[0] ? rowToAgentRun(rows[0]) : null;
}

export async function getActiveRun(conversationId: string): Promise<AgentRunRecord | null> {
  const rows = await getDb()
    .select()
    .from(agentRuns)
    .where(and(
      eq(agentRuns.conversationId, conversationId),
      inArray(agentRuns.status, ["queued", "running"]),
    ))
    .orderBy(agentRuns.createdAt)
    .limit(1);
  return rows[0] ? rowToAgentRun(rows[0]) : null;
}

export async function startAgentRun(input: {
  conversationId: string;
  workflowId?: string | null;
  triggeringMessageId: string;
  triggeringActionId?: string | null;
  clientRequestId?: string | null;
  requestId?: string | null;
  model?: string | null;
  agentVersion?: string | null;
  promptVersion?: string | null;
  contextManifest: Record<string, unknown>;
}): Promise<{ run: AgentRunRecord; reused: boolean; activeConflict: AgentRunRecord | null }> {
  return withSerializableRetry(() => getDb().transaction(
    async (tx) => {
      if (input.clientRequestId) {
        const duplicate = await selectRunByClientRequest(tx, input.conversationId, input.clientRequestId);
        if (duplicate) return { run: duplicate, reused: true, activeConflict: null };
      }

      const active = await selectActiveRun(tx, input.conversationId);
      if (active) return { run: active, reused: false, activeConflict: active };

      const rows = await tx
        .insert(agentRuns)
        .values({
          id: uuid().replace(/-/g, ""),
          conversationId: input.conversationId,
          workflowId: input.workflowId ?? null,
          triggeringMessageId: input.triggeringMessageId,
          triggeringActionId: input.triggeringActionId ?? null,
          status: "running",
          phase: "dispatching",
          clientRequestId: input.clientRequestId ?? null,
          requestId: input.requestId ?? null,
          agentVersion: input.agentVersion ?? null,
          promptVersion: input.promptVersion ?? null,
          contextManifest: {
            ...input.contextManifest,
            model: input.model ?? null,
          },
          startedAt: new Date(),
        })
        .returning();
      return { run: rowToAgentRun(rows[0]), reused: false, activeConflict: null };
    },
    { isolationLevel: "serializable" },
  ));
}

export async function startAgentRunWithMessage(input: {
  selection?: ChatSelection;
  conversationId: string;
  workflowId?: string | null;
  message: {
    role: "user";
    blocks: ConversationBlock[];
    content: string;
    source: string;
  };
  clientRequestId?: string | null;
  requestId?: string | null;
  model?: string | null;
  agentVersion?: string | null;
  promptVersion?: string | null;
  contextManifest: Record<string, unknown>;
}): Promise<{
  run: AgentRunRecord;
  message: ConversationMessageRecord | null;
  reused: boolean;
  activeConflict: AgentRunRecord | null;
}> {
  return withSerializableRetry(() => getDb().transaction(
    async (tx) => {
      if (input.clientRequestId) {
        const duplicate = await selectRunByClientRequest(tx, input.conversationId, input.clientRequestId);
        if (duplicate) return { run: duplicate, message: null, reused: true, activeConflict: null };
      }

      const active = await selectActiveRun(tx, input.conversationId);
      if (active) return { run: active, message: null, reused: false, activeConflict: active };

      if (input.selection) await guardChatSelection(tx, input.conversationId, input.selection);
      const sequence = await nextMessageSequence(tx, input.conversationId);
      const messageRows = await tx
        .insert(conversationMessages)
        .values({
          id: uuid().replace(/-/g, ""),
          conversationId: input.conversationId,
          sequence,
          role: input.message.role,
          blocks: config.standalone ? [] : input.message.blocks,
          content: config.standalone ? null : input.message.content,
          source: input.message.source,
        })
        .returning();
      if (config.standalone) retainBody(messageRows[0].id, input.message, input.conversationId);
      const message = rowToConversationMessage(messageRows[0]);
      const contextManifest = {
        ...(config.standalone ? {} : input.contextManifest),
        trigger_id: message.id,
        trigger_sequence: message.sequence,
        trigger_message_id: message.id,
        trigger_message_sequence: message.sequence,
        trigger_action_id: message.source === "ui_action" ? message.id : null,
        model: input.model ?? null,
      };

      const runRows = await tx
        .insert(agentRuns)
        .values({
          id: uuid().replace(/-/g, ""),
          conversationId: input.conversationId,
          workflowId: input.workflowId ?? null,
          triggeringMessageId: message.id,
          triggeringActionId: message.source === "ui_action" ? message.id : null,
          status: "running",
          phase: "dispatching",
          clientRequestId: input.clientRequestId ?? null,
          requestId: input.requestId ?? null,
          agentVersion: input.agentVersion ?? null,
          promptVersion: input.promptVersion ?? null,
          contextManifest,
          startedAt: new Date(),
        })
        .returning();

      return { run: rowToAgentRun(runRows[0]), message, reused: false, activeConflict: null };
    },
    { isolationLevel: "serializable" },
  ));
}

export class RunClosed extends Error {}

// Lock the running row in the same transaction as each persistent write.
// A worker returning after its lease was retired cannot attach an answer or
// a new preview to a later user turn.
export async function guardChatWrite(
  tx: Pick<ReturnType<typeof getDb>, "execute">, runId: string, conversationId: string, workflowId?: string,
) {
  const claimed = await tx.execute(sql`
    UPDATE agent_runs SET updated_at=clock_timestamp()
     WHERE id=${runId} AND conversation_id=${conversationId} AND status='running'
       ${workflowId ? sql`AND workflow_id=${workflowId}` : sql``}`);
  if (!claimed.rowCount) throw new RunClosed();
}

export async function refreshChatRun(runId: string) {
  const row = await getDb().execute(sql`UPDATE agent_runs SET updated_at=clock_timestamp()
    WHERE id=${runId} AND status='running' AND agent_version IN ('srv-chat-dispatch','srv-post-publication')`);
  return row.rowCount === 1;
}

// Ordinary streaming turns and server continuations both hold the active
// conversation slot. Leave completed actions and other run types untouched.
export async function expireInterruptedChatRuns() {
  await getDb().execute(sql`
    UPDATE agent_runs SET status='failed', phase='failed', ended_at=now(), updated_at=now(),
        failure_code=CASE WHEN agent_version='srv-post-publication'
          THEN 'POST_APPROVAL_FAILED' ELSE 'SRV_STREAM_INTERRUPTED' END,
        failure_message=CASE WHEN agent_version='srv-post-publication'
          THEN 'The follow-up was interrupted after publication.' ELSE 'Request interrupted before completion' END
     WHERE status='running' AND agent_version IN ('srv-chat-dispatch','srv-post-publication')
       AND updated_at < now() - interval '5 minutes'`);
}

export async function markRunSucceeded(input: {
  runId: string;
  afterPublication?: "finished_on_publication" | "remaining_work";
  finalAssistantMessageId?: string | null;
  phase?: string | null;
}): Promise<AgentRunRecord> {
  const rows = await getDb()
    .update(agentRuns)
    .set({
      status: "succeeded",
      afterPublication: input.afterPublication ?? null,
      phase: input.phase ?? "completed",
      finalAssistantMessageId: input.finalAssistantMessageId ?? null,
      failureCode: null,
      failureMessage: null,
      failureMetadata: {},
      endedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(and(eq(agentRuns.id, input.runId), eq(agentRuns.status, "running")))
    .returning();
  if (!rows[0]) throw new RunClosed();
  return rowToAgentRun(rows[0]);
}

export async function markRunFailed(input: {
  runId: string;
  failureCode: string;
  failureMessage: string;
  failureMetadata?: Record<string, unknown>;
  phase?: string | null;
  finalAssistantMessageId?: string | null;
}): Promise<AgentRunRecord> {
  const rows = await getDb()
    .update(agentRuns)
    .set({
      status: "failed",
      phase: input.phase ?? "failed",
      finalAssistantMessageId: input.finalAssistantMessageId ?? null,
      failureCode: input.failureCode,
      failureMessage: input.failureMessage,
      failureMetadata: input.failureMetadata ?? {},
      endedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(and(eq(agentRuns.id, input.runId), eq(agentRuns.status, "running")))
    .returning();
  if (!rows[0]) throw new RunClosed();
  return rowToAgentRun(rows[0]);
}

export async function recordRunActivity(input: AgentRunActivityInput): Promise<void> {
  if (config.standalone) return;
  await getDb()
    .insert(agentRunActivities)
    .values({
      id: uuid().replace(/-/g, ""),
      runId: input.runId,
      eventId: input.eventId,
      sequence: input.sequence,
      category: input.category,
      state: input.state,
      phase: input.phase ?? null,
      actor: input.actor ?? null,
      taskIdentifier: input.taskIdentifier ?? null,
      visibility: input.visibility,
      displayKey: input.displayKey ?? null,
      displayArgs: input.displayArgs ?? {},
      safeDetailSummary: input.safeDetailSummary ?? null,
      updatedAt: sql`NOW()`,
    })
    .onConflictDoUpdate({
      target: [agentRunActivities.runId, agentRunActivities.eventId],
      set: {
        category: input.category,
        state: input.state,
        phase: input.phase ?? null,
        actor: input.actor ?? null,
        taskIdentifier: input.taskIdentifier ?? null,
        visibility: input.visibility,
        displayKey: input.displayKey ?? null,
        displayArgs: input.displayArgs ?? {},
        safeDetailSummary: input.safeDetailSummary ?? null,
        updatedAt: sql`NOW()`,
      },
    });
}

export async function listRecentRuns(conversationId: string, limit = 20): Promise<AgentRunRecord[]> {
  const rows = await getDb()
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.conversationId, conversationId))
    .orderBy(desc(agentRuns.createdAt))
    .limit(limit);
  return rows.map(rowToAgentRun);
}

export async function listRunActivitiesForRuns(runIds: string[]): Promise<AgentRunActivityRecord[]> {
  if (runIds.length === 0 || (config.standalone && !config.retainToolDetails)) return [];
  const rows = await getDb()
    .select()
    .from(agentRunActivities)
    .where(inArray(agentRunActivities.runId, runIds))
    .orderBy(agentRunActivities.runId, agentRunActivities.sequence);
  return rows.map(rowToAgentRunActivity);
}

async function selectRunByClientRequest(
  tx: Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0],
  conversationId: string,
  clientRequestId: string,
): Promise<AgentRunRecord | null> {
  const rows = await tx
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.conversationId, conversationId), eq(agentRuns.clientRequestId, clientRequestId)))
    .limit(1);
  return rows[0] ? rowToAgentRun(rows[0]) : null;
}

async function selectActiveRun(
  tx: Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0],
  conversationId: string,
): Promise<AgentRunRecord | null> {
  const rows = await tx
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.conversationId, conversationId), inArray(agentRuns.status, ["queued", "running"])))
    .orderBy(agentRuns.createdAt)
    .limit(1);
  return rows[0] ? rowToAgentRun(rows[0]) : null;
}

async function nextMessageSequence(
  tx: Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0],
  conversationId: string,
): Promise<number> {
  const rows = await tx
    .select({ sequence: conversationMessages.sequence })
    .from(conversationMessages)
    .where(eq(conversationMessages.conversationId, conversationId))
    .orderBy(desc(conversationMessages.sequence))
    .limit(1);
  return (rows[0]?.sequence ?? 0) + 1;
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

function isRetryableDatabaseRace(error: unknown): boolean {
  const code = nestedErrorCode(error);
  return code === "40001" || code === "23505";
}

function nestedErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  if ("code" in error && typeof error.code === "string") return error.code;
  if ("cause" in error) return nestedErrorCode(error.cause);
  return null;
}

export function rowToAgentRun(row: typeof agentRuns.$inferSelect): AgentRunRecord {
  return {
    id: row.id,
    conversation_id: row.conversationId,
    workflow_id: row.workflowId,
    triggering_message_id: row.triggeringMessageId,
    triggering_action_id: row.triggeringActionId,
    final_assistant_message_id: row.finalAssistantMessageId,
    status: row.status as AgentRunStatus,
    phase: row.phase,
    client_request_id: row.clientRequestId,
    request_id: row.requestId,
    agent_version: row.agentVersion,
    prompt_version: row.promptVersion,
    context_manifest: row.contextManifest,
    failure_code: row.failureCode,
    failure_message: row.failureMessage,
    failure_metadata: row.failureMetadata,
    started_at: row.startedAt instanceof Date ? row.startedAt.toISOString() : row.startedAt,
    ended_at: row.endedAt instanceof Date ? row.endedAt.toISOString() : row.endedAt,
    created_at: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
    updated_at: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : row.updatedAt,
  };
}

export function rowToAgentRunActivity(row: typeof agentRunActivities.$inferSelect): AgentRunActivityRecord {
  return {
    id: row.id,
    run_id: row.runId,
    event_id: row.eventId,
    sequence: row.sequence,
    category: row.category,
    state: row.state,
    phase: row.phase,
    actor: row.actor,
    task_identifier: row.taskIdentifier,
    visibility: row.visibility as AgentActivityVisibility,
    display_key: row.displayKey,
    display_args: row.displayArgs,
    safe_detail_summary: row.safeDetailSummary,
    created_at: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
    updated_at: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : row.updatedAt,
  };
}

function rowToConversationMessage(row: typeof conversationMessages.$inferSelect): ConversationMessageRecord {
  return {
    id: row.id,
    conversation_id: row.conversationId,
    sequence: row.sequence,
    role: row.role as ConversationRole,
    blocks: row.blocks as ConversationBlock[],
    content: row.content,
    source: row.source,
    created_at: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
    updated_at: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : row.updatedAt,
  };
}
