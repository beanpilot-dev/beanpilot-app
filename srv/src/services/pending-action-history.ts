import { config } from "../config.js";
import { getPool } from "../db/pool.js";
import { getConversation } from "../db/conversations.js";
import { listRecentRuns } from "../db/agent-runs.js";
import { readConversationTimeline } from "./conversation-history.js";
import {
  appendConversationMessage,
  ConversationBlock,
  ConversationMessageRecord,
  listConversationMessages,
  pendingActionSummaryBlock,
  uiActionBlock,
} from "../db/conversation-messages.js";
import {
  getPendingAction,
  PendingActionRecord,
  summarizePendingAction,
} from "../db/workflows.js";

export async function appendPendingActionUserReceipt(input: {
  action: PendingActionRecord;
  actionKind: "confirm" | "request_changes" | "cancel";
  text: string;
}): Promise<void> {
  const messages = await listConversationMessages(input.action.conversation_id);
  const target = findPendingActionPreviewTarget(messages, input.action.id);
  if (hasUserReceipt(messages, input.action.id, input.actionKind, target)) return;
  await appendConversationMessage({
    conversationId: input.action.conversation_id,
    role: "system",
    blocks: [uiActionBlock({
      action: input.actionKind,
      text: input.text,
      pendingActionId: input.action.id,
      targetMessageId: target?.messageId,
      targetBlockId: target?.blockId,
    })],
    content: input.text,
    source: "ui_action",
  });
}

export async function appendPendingActionBatchUserReceipts(input: {
  actions: PendingActionRecord[];
  actionKind: "confirm" | "request_changes" | "cancel";
  textForAction: (action: PendingActionRecord, index: number, total: number) => string;
}): Promise<void> {
  const actions = input.actions;
  if (actions.length === 0) return;
  const messages = await listConversationMessages(actions[0].conversation_id);
  const blocks: ConversationBlock[] = [];
  const content: string[] = [];
  for (const [index, action] of actions.entries()) {
    const target = findPendingActionPreviewTarget(messages, action.id);
    if (hasUserReceipt(messages, action.id, input.actionKind, target)) continue;
    const text = input.textForAction(action, index, actions.length);
    blocks.push(uiActionBlock({
      action: input.actionKind,
      text,
      pendingActionId: action.id,
      targetMessageId: target?.messageId,
      targetBlockId: target?.blockId,
    }));
    content.push(text);
  }
  if (blocks.length === 0) return;
  await appendConversationMessage({
    conversationId: actions[0].conversation_id,
    role: "system",
    blocks,
    content: content.join("\n"),
    source: "ui_action",
  });
}

export async function appendPendingActionResolutionMessage(input: {
  action: PendingActionRecord;
  text: string;
}): Promise<void> {
  const messages = await listConversationMessages(input.action.conversation_id);
  if (["active", "applying", "claimed"].includes(input.action.state)
    || hasResolutionReceipt(messages, input.action.id)) return;
  if (config.standalone) input = { ...input, text: terminalReceiptText(input.action) };
  await appendConversationMessage({
    conversationId: input.action.conversation_id,
    role: "assistant",
    blocks: [pendingActionSummaryBlock(summarizePendingAction(input.action), input.text)],
    content: input.text,
    source: "pending_action_resolution",
  });
}

// Recover a crash between recording an outcome and appending its receipt.
// Never re-dispatch. A marked action with no outcome blocks new sends and
// rebind, even if its preview has expired.
export async function recoverStandaloneChat() {
  const pool = getPool();
  await pool.query(`UPDATE conversations
      SET name=to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI "UTC"') || ' · ' || left(id,8)
      WHERE standalone_binding_id IS NOT NULL AND name='Untitled conversation';
    UPDATE pending_actions SET state='expired', resolved_at=NOW()
      WHERE state IN ('active','claimed','applying') AND standalone_dispatched_at IS NULL;
    UPDATE pending_actions SET reconciliation_required_at=COALESCE(reconciliation_required_at,NOW())
      WHERE state='applying' AND standalone_dispatched_at IS NOT NULL;
    UPDATE agent_runs SET status='failed', phase='failed', ended_at=NOW(), failure_code='RESTARTED'
      WHERE status IN ('queued','running')`);
  const missing = await pool.query(`SELECT p.id FROM pending_actions p
    JOIN conversations c ON p.conversation_id=c.id AND c.standalone_binding_id IS NOT NULL
    WHERE p.state IN ('expired','applied','discarded','failed','superseded')
      AND NOT EXISTS (SELECT FROM conversation_messages m WHERE m.conversation_id=p.conversation_id
        AND m.source='pending_action_resolution' AND m.blocks->0->'pending_action'->>'id'=p.id)`);
  for (const { id } of missing.rows) {
    const action = await getPendingAction(id);
    if (action) await appendPendingActionResolutionMessage({ action, text: terminalReceiptText(action) });
  }
}

export async function buildPendingActionResolutionHistory(conversationId: string, requestId: string) {
  const [conversation, runs] = await Promise.all([
    getConversation(conversationId),
    listRecentRuns(conversationId, 1),
  ]);
  const timeline = await readConversationTimeline(conversationId, runs[0]);
  return {
    conversation,
    ...timeline,
    request_id: requestId,
  };
}

export function committedReceiptText(receipt: Record<string, unknown> | null): string {
  const result = receipt?.result && typeof receipt.result === "object"
    ? receipt.result as Record<string, unknown>
    : null;
  const sha = firstString(
    receipt?.commit_sha,
    result?.commit_sha,
    receipt?.commit,
    receipt?.sha,
  );
  const lines = ["Review approved.", "BeanPilot committed the reviewed change after bean-check passed."];
  if (sha && (!config.standalone || /^[0-9a-f]{40}$/i.test(sha))) lines.push(`Git commit: ${sha.slice(0, 12)}`);
  return lines.join("\n");
}

export function terminalReceiptText(action: PendingActionRecord): string {
  switch (action.state) {
    case "applied":
      return committedReceiptText(action.result_receipt);
    case "discarded":
      return "Preview discarded. No ledger change was committed.";
    case "superseded":
      return "Changes requested. This previous preview was superseded and cannot be committed.";
    case "failed":
      if (action.failure_code === "BATCH_REPREPARE_REQUIRED" || action.failure_code === "MUTATION_PRECONDITION_FAILED") {
        return "The prepared changes are stale or share ledger files. No change was published for this preview. Prepare and review a new change set.";
      }
      return "Could not apply this preview. No ledger change was committed.";
    case "expired":
      return "Expired. This preview can no longer be committed.";
    default:
      return "Resolved.";
  }
}

export function userReceiptText(actionKind: "confirm" | "request_changes" | "cancel", index: number, total: number): string {
  if (actionKind === "confirm") {
    return total === 1
      ? "Review approved. BeanPilot is applying the prepared ledger change."
      : `Review approved for change set item ${index + 1} of ${total}.`;
  }
  if (actionKind === "request_changes") {
    return total === 1
      ? "Changes requested for this prepared ledger change."
      : `Changes requested for change set item ${index + 1} of ${total}.`;
  }
  return total === 1
    ? "Prepared ledger change discarded."
    : `Discarded change set item ${index + 1} of ${total}.`;
}

function findPendingActionPreviewTarget(
  messages: ConversationMessageRecord[],
  pendingActionId: string,
): { messageId: string; blockId: string } | null {
  for (const message of messages) {
    for (const block of message.blocks) {
      if (blockPendingActionId(block) === pendingActionId) {
        return { messageId: message.id, blockId: block.id };
      }
    }
  }
  return null;
}

function hasUserReceipt(
  messages: ConversationMessageRecord[],
  pendingActionId: string,
  actionKind: "confirm" | "request_changes" | "cancel",
  target: { messageId: string; blockId: string } | null,
): boolean {
  return messages.some((message) =>
    message.source === "ui_action"
    && message.blocks.some((block) => isMatchingUserReceiptBlock(
      block,
      pendingActionId,
      actionKind,
      target,
    )),
  );
}

function isMatchingUserReceiptBlock(
  block: ConversationBlock,
  pendingActionId: string,
  actionKind: "confirm" | "request_changes" | "cancel",
  target: { messageId: string; blockId: string } | null,
): boolean {
  if (block.type !== "ui_action" || block.action !== actionKind) return false;
  if (block.pending_action_id) return block.pending_action_id === pendingActionId;
  return Boolean(
    target
    && block.target_message_id === target.messageId
    && block.target_block_id === target.blockId,
  );
}

function hasResolutionReceipt(
  messages: ConversationMessageRecord[],
  pendingActionId: string,
): boolean {
  return messages.some((message) =>
    message.source === "pending_action_resolution"
    && message.blocks.some((block) => blockPendingActionId(block) === pendingActionId),
  );
}

function blockPendingActionId(block: ConversationBlock): string | null {
  if (block.type === "pending_action_summary") return block.pending_action.id;
  if (block.type === "transaction_preview" || block.type === "batch_preview") {
    return block.pending_action?.id ?? block.pending_action_id ?? null;
  }
  return null;
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}
