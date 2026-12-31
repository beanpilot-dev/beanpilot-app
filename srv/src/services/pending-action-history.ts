import { config } from "../config.js";
import { getPool } from "../db/pool.js";
import { getConversation } from "../db/conversations.js";
import { summarizeRun } from "./run-summary.js";
import { listRunActivitiesForRuns } from "../db/agent-runs.js";
import { readConversationProgress, readConversationTimeline } from "./conversation-history.js";
import {
  appendReceiptIfMissing,
  ConversationBlock,
  hasResolutionReceipt,
  type MessageTransaction,
  readReviewMessages,
  pendingActionSummaryBlock,
  uiActionBlock,
} from "../db/conversation-messages.js";
import {
  acknowledgeReceipt,
  expireUnsentClaims,
  getPendingAction,
  listMissingReceipts,
  PendingActionRecord,
  summarizePendingAction,
} from "../db/workflows.js";

export async function appendPendingActionUserReceipt(input: {
  action: PendingActionRecord;
  actionKind: "confirm" | "request_changes" | "cancel";
  text: string;
}): Promise<void> {
  return appendPendingActionBatchUserReceipts({
    actions: [input.action],
    actionKind: input.actionKind,
    textForAction: () => input.text,
  });
}

type BatchReceipt = {
  actions: PendingActionRecord[];
  actionKind: "confirm" | "request_changes" | "cancel";
  textForAction: (action: PendingActionRecord, index: number, total: number) => string;
};

export async function appendPendingActionBatchUserReceipts(input: BatchReceipt, transaction?: MessageTransaction): Promise<void> {
  const actions = input.actions;
  if (actions.length === 0) return;
  const conversationId = actions[0].conversation_id;
  if (actions.some((action) => action.conversation_id !== conversationId)) {
    throw new Error("Cannot combine approval receipts across conversations");
  }
  await appendReceiptIfMissing(conversationId, async (tx) => {
    const messages = await readReviewMessages(conversationId, actions.map((a) => a.id), input.actionKind, tx);
    return missingUserReceipt(input, messages);
  }, transaction);
}

function missingUserReceipt(input: BatchReceipt, messages: Awaited<ReturnType<typeof readReviewMessages>>) {
  const { actions } = input;
  const targets = new Map<string, { messageId: string; blockId: string }>();
  const receipts = new Set<string>();
  const legacy = new Map<string, Set<string>>();
  for (const message of messages) {
    for (const block of message.blocks) {
      const id = blockPendingActionId(block);
      if (id && !targets.has(id)) targets.set(id, { messageId: message.id, blockId: block.id });
      if (message.source !== "ui_action" || block.type !== "ui_action" || block.action !== input.actionKind) continue;
      if (block.pending_action_id) {
        receipts.add(block.pending_action_id);
      } else if (block.target_message_id && block.target_block_id) {
        const ids = legacy.get(block.target_message_id) ?? new Set<string>();
        ids.add(block.target_block_id);
        legacy.set(block.target_message_id, ids);
      }
    }
  }
  const blocks: ConversationBlock[] = [];
  const content: string[] = [];
  for (const [index, action] of actions.entries()) {
    const target = targets.get(action.id);
    if (receipts.has(action.id) || (target && legacy.get(target.messageId)?.has(target.blockId))) continue;
    receipts.add(action.id);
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
  return { role: "system" as const, blocks, content: content.join("\n"), source: "ui_action" };
}

export async function appendPendingActionResolutionMessage(input: {
  action: PendingActionRecord;
  text: string;
}, transaction?: MessageTransaction): Promise<void> {
  const { action } = input;
  if (["active", "applying", "claimed"].includes(action.state)) return;
  await appendReceiptIfMissing(action.conversation_id, async (tx) => {
    if (action.state === "applied" || action.state === "failed") await acknowledgeReceipt(tx, action);
    if (await hasResolutionReceipt(action.conversation_id, action.id, tx)) return;
    const text = config.standalone ? terminalReceiptText(action) : input.text;
    return {
      role: "assistant",
      blocks: [pendingActionSummaryBlock({ ...summarizePendingAction(action), display_summary: {} }, text)],
      content: text,
      source: "pending_action_resolution",
    };
  }, transaction);
}

// Bounded background repair also covers ordinary approvals and terminal
// members of an old group. One unavailable history cannot block the others.
export async function recoverPublicationReceipts() {
  await expireUnsentClaims();
  const pending = await listMissingReceipts();
  let failed = false;
  for (const action of pending) {
    try {
      await appendPendingActionResolutionMessage({ action, text: terminalReceiptText(action) });
    } catch {
      failed = true;
    }
  }
  if (failed) throw new Error("Publication receipt unavailable");
}

// For a new local decision the caller supplies the same transaction that
// terminates the review. On a retry only fill missing records. The standalone
// transcript is ephemeral, so never synthesize an old user click on replay.
export async function recordDecisionHistory(
  actionKind: BatchReceipt["actionKind"] | null,
  actions: PendingActionRecord[],
  transaction?: MessageTransaction,
) {
  if (actionKind && (transaction || !config.standalone)) {
    await appendPendingActionBatchUserReceipts({
      actions, actionKind, textForAction: (_action, index, total) => userReceiptText(actionKind, index, total),
    }, transaction);
  }
  for (const action of actions) {
    await appendPendingActionResolutionMessage({ action, text: terminalReceiptText(action) }, transaction);
  }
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
    UPDATE agent_runs SET status='failed', phase='failed', ended_at=NOW(),
      failure_code=CASE WHEN agent_version='srv-post-publication' THEN 'POST_APPROVAL_PAUSED' ELSE 'RESTARTED' END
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

export class PendingHistoryUnavailable extends Error {}

export async function buildPendingActionResolutionHistory(conversationId: string, requestId: string) {
  // The resolution routes authorize the workflow before they act. Verify
  // again after the asynchronous timeline reads, immediately before delivery.
  const { runs, publication_states } = await readConversationProgress(conversationId);
  const [timeline, activities] = await Promise.all([
    readConversationTimeline(conversationId, runs[0]),
    listRunActivitiesForRuns(runs.map(run => run.id)),
  ]);
  const conversation = await getConversation(conversationId);
  if (!conversation) throw new PendingHistoryUnavailable();
  return {
    conversation,
    ...timeline,
    publication_states,
    agent_runs: runs.map(run => summarizeRun(run, activities.filter(a => a.run_id === run.id))),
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
  if (sha && /^[0-9a-f]{40}$/i.test(sha)) lines.push(`Git commit: ${sha.slice(0, 12)}`);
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
