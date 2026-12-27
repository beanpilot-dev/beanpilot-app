import { config } from "../config.js";
import { readBody, retainBody } from "../lib/standalone-chat-memory.js";
import { and, count, desc, eq, gt, lt, max, min } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { getDb } from "./drizzle.js";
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

export async function appendConversationMessage(input: {
  conversationId: string;
  role: ConversationRole;
  blocks: ConversationBlock[];
  content?: string | null;
  source?: string | null;
}): Promise<ConversationMessageRecord> {
  return withSerializableRetry(() => getDb().transaction(
    async (tx) => {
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
      if (config.standalone) retainBody(rows[0].id, input);
      return rowToConversationMessage(rows[0]);
    },
    { isolationLevel: "serializable" },
  ));
}

export async function listConversationMessages(conversationId: string): Promise<ConversationMessageRecord[]> {
  const rows = await getDb()
    .select()
    .from(conversationMessages)
    .where(eq(conversationMessages.conversationId, conversationId))
    .orderBy(conversationMessages.sequence);
  return rows.map(rowToConversationMessage);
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

function rowToConversationMessage(row: typeof conversationMessages.$inferSelect): ConversationMessageRecord {
  return {
    id: row.id,
    conversation_id: row.conversationId,
    sequence: row.sequence,
    role: row.role as ConversationRole,
    blocks: (config.standalone ? readBody(row.id)?.blocks : undefined) ?? row.blocks as ConversationBlock[],
    content: (config.standalone ? readBody(row.id)?.content : undefined) ?? row.content,
    source: row.source,
    created_at: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
    updated_at: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : row.updatedAt,
  };
}
