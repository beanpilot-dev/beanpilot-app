import { config } from "../config.js";
import { readBody, retainBody, retainedReviewIds } from "../lib/standalone-chat-memory.js";
import { and, count, desc, eq, gt, lt, max, min, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { getDb } from "./drizzle.js";
import { guardChatWrite } from "./agent-runs.js";
import { conversationMessages } from "./schema.js";
import type { PendingActionSummary } from "./workflows.js";

export type ConversationRole = "user" | "assistant" | "system" | "tool";

export type ConversationBlock =
  | { id: string; type: "text"; text: string }
  | { id: string; type: "markdown"; text: string }
  | { id: string; type: "transaction_preview"; text: string; pending_action_id?: string | null; pending_action?: PendingActionSummary | null }
  | { id: string; type: "batch_preview"; text: string; pending_action_id?: string | null; pending_action?: PendingActionSummary | null }
  | { id: string; type: "pending_action_summary"; text?: string | null; pending_action: PendingActionSummary }
  | { id: string; type: "report"; text: string }
  | { id: string; type: "notice"; tone: "info" | "warning" | "error"; text: string }
  | {
      id: string;
      type: "ui_action";
      action: "confirm" | "request_changes" | "edit_before_commit" | "cancel";
      text: string;
      pending_action_id?: string;
      target_message_id?: string;
      target_block_id?: string;
    };

export interface ConversationMessageRecord {
  id: string;
  conversation_id: string;
  sequence: number;
  role: ConversationRole;
  blocks: ConversationBlock[];
  content: string | null;
  source: string | null;
  created_at: string;
  updated_at: string;
}

export interface AgentHistoryMessage {
  role: ConversationRole;
  content: string;
}

export const ONBOARDING_WELCOME_PROMPT_SOURCE = "onboarding_welcome_prompt";

export type MessageTransaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];
type ReceiptReader = Pick<ReturnType<typeof getDb>, "execute">;

type NewMessage = {
  conversationId: string;
  role: ConversationRole;
  blocks: ConversationBlock[];
  content?: string | null;
  source?: string | null;
  authorRunId?: string;
};

export async function appendConversationMessage(input: NewMessage): Promise<ConversationMessageRecord> {
  return withSerializableRetry(() => getDb().transaction(
    (tx) => insertMessage(tx, input), { isolationLevel: "serializable" },
  ));
}

// A concurrent retry may have won the sequence while the first attempt was
// looking up receipts. Repeat the lookup and append in the same transaction.
export async function appendReceiptIfMissing(
  conversationId: string,
  build: (tx: ReceiptReader) => Promise<Omit<NewMessage, "conversationId"> | undefined>,
  transaction?: MessageTransaction,
): Promise<void> {
  const append = async (tx: MessageTransaction) => {
    const message = await build(tx);
    if (message) await insertMessage(tx, { ...message, conversationId });
  };
  if (transaction) return append(transaction);
  await withSerializableRetry(() => getDb().transaction(append, { isolationLevel: "serializable" }));
}

async function insertMessage(tx: MessageTransaction, input: NewMessage) {
  if (input.authorRunId) await guardChatWrite(tx, input.authorRunId, input.conversationId);
  const sequence = await nextMessageSequence(tx, input.conversationId);
  const rows = await tx
    .insert(conversationMessages)
    .values({
      id: uuid().replace(/-/g, ""),
      conversationId: input.conversationId,
      sequence,
      role: input.role,
      // Only the server-generated outcome and public action identifiers
      // survive restart. Standalone previews and messages stay in memory.
      blocks: config.standalone && input.source !== "pending_action_resolution" ? [] : input.blocks,
      content: config.standalone ? null : input.content ?? null,
      source: input.source ?? null,
    })
    .returning();
  if (config.standalone) retainBody(rows[0].id, input, input.conversationId);
  return rowToConversationMessage(rows[0]);
}

export async function listConversationMessages(conversationId: string): Promise<ConversationMessageRecord[]> {
  const rows = await getDb()
    .select()
    .from(conversationMessages)
    .where(eq(conversationMessages.conversationId, conversationId))
    .orderBy(conversationMessages.sequence);
  return rows.map(rowToConversationMessage);
}

// The outcome is durable even in standalone mode. Keep this check separate
// from previews: a batch dispatch can finish one action at a time.
export async function hasResolutionReceipt(
  conversationId: string, actionId: string, tx: ReceiptReader = getDb(),
) {
  const result = await tx.execute(sql`
    SELECT 1 FROM conversation_messages m
    WHERE conversation_id = ${conversationId} AND source = 'pending_action_resolution'
      AND EXISTS (
        SELECT FROM jsonb_array_elements(m.blocks) block
        WHERE CASE block->>'type'
          WHEN 'pending_action_summary' THEN block->'pending_action'->>'id'
          WHEN 'transaction_preview' THEN COALESCE(block->'pending_action'->>'id', block->>'pending_action_id')
          WHEN 'batch_preview' THEN COALESCE(block->'pending_action'->>'id', block->>'pending_action_id')
        END = ${actionId}
      )
    LIMIT 1`);
  return result.rows.length > 0;
}

// Pick candidate messages in the database. Older UI receipts identify their
// target by message and block only. Preserve the first preview in sequence
// order and match those receipts in memory using the same rules as today.
export async function readReviewMessages(
  conversationId: string, actionIds: string[], kind: string, tx: ReceiptReader = getDb(),
) {
  const memoryIds = config.standalone ? retainedReviewIds(conversationId, actionIds, kind) : [];
  type Review = Pick<ConversationMessageRecord, "id" | "source" | "blocks">;
  const { rows } = await tx.execute<Review>(sql`
    WITH matching AS (
      SELECT m.id FROM conversation_messages m
      WHERE m.conversation_id = ${conversationId} AND (
        id = ANY(${sql.param(memoryIds)}::text[]) OR EXISTS (
          SELECT FROM jsonb_array_elements(m.blocks) block WHERE
            block->'pending_action'->>'id' = ANY(${sql.param(actionIds)}::text[])
            OR block->>'pending_action_id' = ANY(${sql.param(actionIds)}::text[])
        )
      )
    )
    SELECT m.id, m.source, m.blocks FROM conversation_messages m
    WHERE m.conversation_id = ${conversationId} AND (
      m.id IN (SELECT id FROM matching)
      OR (m.source = 'ui_action' AND EXISTS (
        SELECT FROM jsonb_array_elements(m.blocks) block
        WHERE block->>'type' = 'ui_action' AND block->>'action' = ${kind}
          AND COALESCE(block->>'pending_action_id', '') = ''
          AND block->>'target_message_id' IN (SELECT id FROM matching)
      ))
    ) ORDER BY m.sequence`);
  if (config.standalone) {
    for (const row of rows) row.blocks = readBody(row.id)?.blocks ?? row.blocks;
  }
  return rows;
}

// The sequence index is unique per conversation. Only append operations are
// supported. Return the anchor identity so a restored or replaced timeline
// cannot silently splice onto a browser's old prefix.
export async function readMessagePage(conversationId: string, after: number, limit: number) {
  const table = conversationMessages;
  const scope = eq(table.conversationId, conversationId);
  const anchor = after === 0 ? undefined : (await getDb()
    .select({ id: table.id, updatedAt: table.updatedAt })
    .from(table).where(and(scope, eq(table.sequence, after))).limit(1))[0];
  const rows = await getDb().select().from(table)
    .where(and(scope, gt(table.sequence, after)))
    .orderBy(table.sequence).limit(limit + 1);
  const messages = rows.slice(0, limit).map(rowToConversationMessage);
  return {
    messages,
    updatedAt: messages.at(-1)?.updated_at ?? anchor?.updatedAt.toISOString() ?? null,
    page: {
      after,
      anchor_id: anchor?.id ?? null,
      has_more: rows.length > limit,
    },
  };
}

export async function readPriorMessages(conversationId: string, before: number | undefined, limit: number) {
  const table = conversationMessages;
  const rows = await getDb().select().from(table)
    .where(and(eq(table.conversationId, conversationId), before === undefined ? undefined : lt(table.sequence, before)))
    .orderBy(desc(table.sequence)).limit(limit);
  return rows.map(rowToConversationMessage);
}

export async function describePriorMessages(conversationId: string, before: number) {
  const table = conversationMessages;
  const [row] = await getDb()
    .select({ count: count(), first: min(table.sequence), last: max(table.sequence) })
    .from(table)
    .where(and(eq(table.conversationId, conversationId), lt(table.sequence, before)));
  return row;
}

export async function getLatestAssistantMessage(conversationId: string): Promise<ConversationMessageRecord | null> {
  const rows = await getDb()
    .select()
    .from(conversationMessages)
    .where(and(eq(conversationMessages.conversationId, conversationId), eq(conversationMessages.role, "assistant")))
    .orderBy(desc(conversationMessages.sequence))
    .limit(1);
  return rows[0] ? rowToConversationMessage(rows[0]) : null;
}

export function projectMessagesForAgent(messages: ConversationMessageRecord[]): AgentHistoryMessage[] {
  return messages
    .filter((message) => !isHiddenConversationMessage(message))
    .filter((message) => message.role === "user" || message.role === "assistant" || message.role === "system")
    .map((message) => ({
      role: message.role,
      content: message.source === "ui_action"
        ? `UI control event: ${message.content ?? blocksToText(message.blocks)}`
        : message.content ?? blocksToText(message.blocks),
    }))
    .filter((message) => message.content.trim().length > 0);
}

export function structuredMessagesToHistory(messages: ConversationMessageRecord[]): AgentHistoryMessage[] {
  return projectMessagesForAgent(messages);
}

export function isHiddenConversationMessage(message: Pick<ConversationMessageRecord, "source">): boolean {
  return message.source === ONBOARDING_WELCOME_PROMPT_SOURCE;
}

export function textBlock(text: string): ConversationBlock {
  return { id: uuid().replace(/-/g, ""), type: "text", text };
}

export function markdownBlock(text: string): ConversationBlock {
  return { id: uuid().replace(/-/g, ""), type: "markdown", text };
}

export function previewBlock(text: string, kind: "transaction_preview" | "batch_preview" = "transaction_preview"): ConversationBlock {
  return { id: uuid().replace(/-/g, ""), type: kind, text };
}

export function pendingActionSummaryBlock(
  pendingAction: PendingActionSummary,
  text?: string | null,
): ConversationBlock {
  return {
    id: uuid().replace(/-/g, ""),
    type: "pending_action_summary",
    text: text ?? null,
    // Resolve live previews from the bounded review store. A transcript
    // must not keep an independent copy of the exact diff or tool output.
    pending_action: config.standalone ? { ...pendingAction, display_summary: {}, metadata: undefined } : pendingAction,
  };
}

export function noticeBlock(text: string, tone: "info" | "warning" | "error" = "info"): ConversationBlock {
  return { id: uuid().replace(/-/g, ""), type: "notice", tone, text };
}

export function uiActionBlock(input: {
  action: "confirm" | "request_changes" | "edit_before_commit" | "cancel";
  text: string;
  pendingActionId?: string;
  targetMessageId?: string;
  targetBlockId?: string;
}): ConversationBlock {
  return {
    id: uuid().replace(/-/g, ""),
    type: "ui_action",
    action: input.action,
    text: input.text,
    pending_action_id: input.pendingActionId,
    target_message_id: input.targetMessageId,
    target_block_id: input.targetBlockId,
  };
}

export function blocksToText(blocks: ConversationBlock[]): string {
  return blocks
    .map((block) => {
      if ("text" in block) return block.text;
      return "";
    })
    .filter(Boolean)
    .join("\n\n");
}

export function firstBlockId(message: ConversationMessageRecord | null): string | undefined {
  return message?.blocks[0]?.id;
}

async function nextMessageSequence(
  tx: MessageTransaction,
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

function rowToConversationMessage(row: typeof conversationMessages.$inferSelect): ConversationMessageRecord {
  const body = config.standalone ? readBody(row.id) : undefined;
  return {
    id: row.id,
    conversation_id: row.conversationId,
    sequence: row.sequence,
    role: row.role as ConversationRole,
    blocks: body?.blocks ?? row.blocks as ConversationBlock[],
    content: body?.content ?? row.content,
    source: row.source,
    created_at: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
    updated_at: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : row.updatedAt,
  };
}
