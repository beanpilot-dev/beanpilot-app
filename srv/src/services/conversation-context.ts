import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  readPriorMessages,
  describePriorMessages,
  AgentHistoryMessage,
  ConversationBlock,
  ConversationMessageRecord,
} from "../db/conversation-messages.js";
import { getDb } from "../db/drizzle.js";
import { conversationContext } from "../db/schema.js";

const DEFAULT_CONTEXT_CHAR_BUDGET = 48000;
const RECENT_CONTEXT_CHAR_BUDGET = 28000;

export interface AssembledConversationContext {
  messages: AgentHistoryMessage[];
  manifest: Record<string, unknown>;
}

interface ContextState {
  pinnedInstructions: string | null;
  durableBrief: string | null;
  memoryFacts: Record<string, unknown>[];
  summaryText: string | null;
  summaryCoverageSequence: number;
  summaryRevision: number;
}

// Stop only when even the visible suffix alone exceeds the full budget.
// Hidden or empty rows must never crowd out older useful context.
export async function loadContextWindow(conversationId: string) {
  const pageSize = 128;
  const newestFirst: ConversationMessageRecord[] = [];
  let size = 0;
  while (true) {
    const page = await readPriorMessages(conversationId, newestFirst.at(-1)?.sequence, pageSize);
    newestFirst.push(...page);
    if (page.length < pageSize) break;
    for (const row of page) {
      const visible = projectVisibleMessage(row);
      if (visible) size += messageSize(visible);
    }
    if (size > DEFAULT_CONTEXT_CHAR_BUDGET) {
      const omittedPrefix = await describePriorMessages(conversationId, page[page.length - 1].sequence);
      return { messages: newestFirst.reverse(), omittedPrefix };
    }
  }
  return { messages: newestFirst.reverse() };
}

export async function assembleConversationContext(input: {
  conversationId: string;
  messages: ConversationMessageRecord[];
  omittedPrefix?: Awaited<ReturnType<typeof describePriorMessages>>;
  trigger: string;
  model: string;
  promptVersion: string;
  ledgerHead?: Record<string, unknown> | null;
  charBudget?: number;
}): Promise<AssembledConversationContext> {
  const context = await loadConversationContext(input.conversationId);
  const prefix = buildContextPrefix(context);
  const visibleMessages = input.messages
    .map(projectVisibleMessage)
    .filter((message): message is AgentHistoryMessage => Boolean(message));
  const budget = input.charBudget ?? DEFAULT_CONTEXT_CHAR_BUDGET;
  const fullMessages = [...prefix, ...visibleMessages];

  if (estimatedSize(fullMessages, input.trigger) <= budget) {
    return {
      messages: fullMessages,
      manifest: buildManifest({
        context,
        mode: "full",
        includedMessages: input.messages,
        omittedMessages: [],
        projectedMessageCount: fullMessages.length,
        model: input.model,
        promptVersion: input.promptVersion,
        ledgerHead: input.ledgerHead ?? null,
      }),
    };
  }

  const summaryMessages = buildSummaryPrefix(context);
  const remainingBudget = Math.max(1, Math.min(
    RECENT_CONTEXT_CHAR_BUDGET,
    budget - estimatedSize(summaryMessages, input.trigger),
  ));
  const recent = selectRecentMessages(input.messages, remainingBudget, input.trigger);
  const recentProjected = recent
    .map(projectVisibleMessage)
    .filter((message): message is AgentHistoryMessage => Boolean(message));
  const fallbackMessages = [...summaryMessages, ...recentProjected];
  const selectedIds = new Set(recent.map((message) => message.id));
  const omitted = input.messages.filter((message) => !selectedIds.has(message.id));

  return {
    messages: fallbackMessages,
    manifest: buildManifest({
      context,
      mode: "summary_recent",
      includedMessages: recent,
      omittedMessages: omitted,
      omittedPrefix: input.omittedPrefix,
      projectedMessageCount: fallbackMessages.length,
      model: input.model,
      promptVersion: input.promptVersion,
      ledgerHead: input.ledgerHead ?? null,
    }),
  };
}

async function loadConversationContext(conversationId: string): Promise<ContextState> {
  const rows = await getDb()
    .select()
    .from(conversationContext)
    .where(eq(conversationContext.conversationId, conversationId))
    .limit(1);
  const row = rows[0];
  if (!row) {
    return {
      pinnedInstructions: null,
      durableBrief: null,
      memoryFacts: [],
      summaryText: null,
      summaryCoverageSequence: 0,
      summaryRevision: 0,
    };
  }
  return {
    pinnedInstructions: row.pinnedInstructions,
    durableBrief: row.durableBrief,
    memoryFacts: row.memoryFacts,
    summaryText: row.summaryText,
    summaryCoverageSequence: row.summaryCoverageSequence,
    summaryRevision: row.summaryRevision,
  };
}

function buildContextPrefix(context: ContextState): AgentHistoryMessage[] {
  const messages: AgentHistoryMessage[] = [];
  if (context.pinnedInstructions?.trim()) {
    messages.push({ role: "system", content: `Pinned conversation instructions:\n${context.pinnedInstructions.trim()}` });
  }
  if (context.durableBrief?.trim()) {
    messages.push({ role: "system", content: `Conversation brief:\n${context.durableBrief.trim()}` });
  }
  const facts = stableMemoryFactsText(context.memoryFacts);
  if (facts) {
    messages.push({ role: "system", content: `Stable conversation memory:\n${facts}` });
  }
  if (context.summaryText?.trim()) {
    messages.push({ role: "system", content: `Older conversation summary:\n${context.summaryText.trim()}` });
  }
  return messages;
}

function buildSummaryPrefix(context: ContextState): AgentHistoryMessage[] {
  const messages = buildContextPrefix(context);
  if (!context.summaryText?.trim() && !context.durableBrief?.trim()) {
    messages.push({
      role: "system",
      content: "Older conversation content was omitted because the context budget was exceeded. Use the recent visible transcript below as the primary reference.",
    });
  }
  return messages;
}

function stableMemoryFactsText(facts: Record<string, unknown>[]): string | null {
  const lines = facts
    .map((fact) => {
      const text = typeof fact.text === "string"
        ? fact.text
        : typeof fact.value === "string"
          ? fact.value
          : null;
      return text?.trim() || null;
    })
    .filter((line): line is string => Boolean(line));
  return lines.length ? lines.map((line) => `- ${line}`).join("\n") : null;
}

function projectVisibleMessage(message: ConversationMessageRecord): AgentHistoryMessage | null {
  if (message.role !== "user" && message.role !== "assistant" && message.role !== "system") {
    return null;
  }
  const content = projectBlocks(message.blocks) || message.content || "";
  const trimmed = content.trim();
  if (!trimmed) return null;
  return { role: message.role, content: trimmed };
}

function projectBlocks(blocks: ConversationBlock[]): string {
  return blocks
    .map(projectBlock)
    .filter(Boolean)
    .join("\n\n");
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

// The display text alone can be identical across independent proposals.
// Match the earlier turn to its decision and receipt without giving the model
// an actionable ID, a write payload or a second copy of the user's message.
function reviewReference(id: string | null | undefined): string {
  if (!id) return "";
  const label = createHash("sha256").update(id).digest("hex").slice(0, 16);
  return ` [review ${label}]`;
}

function projectBlock(block: ConversationBlock): string {
  switch (block.type) {
    case "text":
    case "markdown":
    case "report":
      return block.text;
    case "notice":
      return `Notice (${block.tone}): ${block.text}`;
    case "transaction_preview":
    case "batch_preview": {
      const kind = block.type === "transaction_preview" ? "ledger transaction" : "batch ledger";
      const ref = reviewReference(block.pending_action?.id ?? block.pending_action_id);
      return `Display-only historical ${kind} preview${ref}:\n${block.text}`;
    }
    case "pending_action_summary": {
      const summary = block.text
        || firstString(
          block.pending_action.display_summary.summary,
          block.pending_action.display_summary.description,
          block.pending_action.display_summary.title,
        )
        || "Pending action summary";
      const ref = reviewReference(block.pending_action.id);
      return `Pending action summary shown to the user${ref} (not executable from chat context):\n${summary}`;
    }
    case "ui_action": {
      const ref = reviewReference(block.pending_action_id);
      const note = block.text.trim() ? ` ${block.text}` : "";
      return `Display-only UI action record: ${block.action}${ref}.${note}`;
    }
    default:
      return "";
  }
}

function selectRecentMessages(
  messages: ConversationMessageRecord[],
  budget: number,
  trigger: string,
): ConversationMessageRecord[] {
  const selected: ConversationMessageRecord[] = [];
  let size = trigger.length;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const projected = projectVisibleMessage(messages[i]);
    if (!projected) continue;
    const nextSize = size + messageSize(projected);
    if (nextSize > budget) break;
    selected.push(messages[i]);
    size = nextSize;
  }
  return selected.reverse();
}

function messageSize(message: AgentHistoryMessage) {
  return message.role.length + message.content.length + 8;
}

function estimatedSize(messages: AgentHistoryMessage[], trigger: string): number {
  return messages.reduce((sum, message) => sum + messageSize(message), trigger.length);
}

function buildManifest(input: {
  context: ContextState;
  mode: "full" | "summary_recent";
  includedMessages: ConversationMessageRecord[];
  omittedMessages: ConversationMessageRecord[];
  omittedPrefix?: Awaited<ReturnType<typeof describePriorMessages>>;
  projectedMessageCount: number;
  model: string;
  promptVersion: string;
  ledgerHead: Record<string, unknown> | null;
}): Record<string, unknown> {
  return {
    prompt_version: input.promptVersion,
    model: input.model,
    assembly_mode: input.mode,
    summary_revision: input.context.summaryRevision,
    summary_coverage_sequence: input.context.summaryCoverageSequence,
    included_message_range: messageRange(input.includedMessages),
    included_message_count: input.includedMessages.length,
    projected_message_count: input.projectedMessageCount,
    omitted_message_range: input.omittedPrefix?.count ? {
      from_sequence: input.omittedPrefix.first,
      to_sequence: input.omittedMessages.at(-1)?.sequence ?? input.omittedPrefix.last,
    } : messageRange(input.omittedMessages),
    omitted_message_count: input.omittedMessages.length + (input.omittedPrefix?.count ?? 0),
    trigger_id: null,
    trigger_sequence: null,
    ledger_head: input.ledgerHead,
  };
}

function messageRange(messages: ConversationMessageRecord[]): { from_sequence: number; to_sequence: number } | null {
  if (messages.length === 0) return null;
  return {
    from_sequence: messages[0].sequence,
    to_sequence: messages[messages.length - 1].sequence,
  };
}
