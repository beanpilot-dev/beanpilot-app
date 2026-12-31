import { config } from "../config.js";
import { listRecentRuns, type AgentRunRecord } from "../db/agent-runs.js";
import { activeInlineReviews, conversationPublications } from "../db/approval-inbox.js";
import { getConversation } from "../db/conversations.js";
import {
  type ConversationMessageRecord,
  listConversationMessages,
  readMessagePage,
  structuredMessagesToHistory,
} from "../db/conversation-messages.js";
import { listActivePendingActions, summarizePendingAction, type PendingActionRecord, type PendingActionSummary } from "../db/workflows.js";
import { approvedDisplay } from "./approval-inbox.js";
import { currentScope, stillCurrent } from "./approval-scope.js";

async function inlinePreviews(conversationId: string, pending: PendingActionRecord[]) {
  const allowed = new Map<string, PendingActionSummary>();
  if (!pending.length) return allowed;
  const conversation = await getConversation(conversationId);
  if (!conversation) return allowed;
  const scope = await currentScope(conversation.user_id);
  if (!scope || scope.workspaceId !== conversation.workspace_id) return allowed;
  const groups = await activeInlineReviews(scope, conversationId);
  const byId = new Map(pending.map(action => [action.id, action]));
  for (const group of groups) {
    const members = Object.entries(group.digests);
    const previews = members.flatMap(([id, digest]) => {
      const action = byId.get(id);
      if (!action || action.workflow_id !== group.id || action.payload_digest !== digest
        || action.workspace_id !== scope.workspaceId) return [];
      const display = approvedDisplay(scope.target, action);
      return display ? [{ ...summarizePendingAction(action), display_summary: display }] : [];
    });
    if (previews.length !== members.length) continue;
    for (const action of previews) allowed.set(action.id, action);
  }
  return await stillCurrent(scope) ? allowed : new Map<string, PendingActionSummary>();
}

// A historical message is a reference, never a fallback for an unavailable
// preview. Preserve its identity/text and any terminal receipt, but only
// attach a live display when every sibling is still reviewable together.
export async function visibleTimeline(
  conversationId: string, pending: PendingActionRecord[], messages: ConversationMessageRecord[],
) {
  if (config.demo) return { pendingActions: pending.map(summarizePendingAction), messages };
  const allowed = await inlinePreviews(conversationId, pending);
  return {
    pendingActions: pending.flatMap(action => allowed.get(action.id) ?? []),
    messages: messages.map(message => ({
      ...message,
      blocks: message.blocks.map(block => {
        if (!("pending_action" in block) || !block.pending_action) return block;
        const { metadata: _private, ...summary } = block.pending_action;
        const current = allowed.get(summary.id);
        const display_summary = current && current.payload_digest === summary.payload_digest
          && current.workflow_id === summary.workflow_id && current.conversation_id === summary.conversation_id
          ? current.display_summary : {};
        return { ...block, pending_action: { ...summary, display_summary } };
      }),
    })),
  };
}

// Read the handoff first. Once a publication disappears from this set its
// receipt and any queued continuation are already committed. Reading runs
// next and messages last preserves the same guarantee for the final reply.
export async function readConversationProgress(conversationId: string) {
  const publication_states = config.demo ? [] : await conversationPublications(conversationId);
  const runs = await listRecentRuns(conversationId);
  return { publication_states, runs };
}

export async function readConversationTimeline(
  conversationId: string,
  latestRun: AgentRunRecord | undefined,
  cursor?: { after: number; limit: number },
) {
  const [result, pending] = await Promise.all([
    cursor
      ? readMessagePage(conversationId, cursor.after, cursor.limit)
      : listConversationMessages(conversationId).then((messages) => ({
        messages, page: undefined, updatedAt: messages.at(-1)?.updated_at ?? null,
      })),
    listActivePendingActions(conversationId),
  ]);
  const { pendingActions, messages } = await visibleTimeline(conversationId, pending, result.messages);
  return {
    now: new Date().toISOString(),
    ...(result.page ? { history_page: result.page } : {}),
    messages: result.page ? [] : structuredMessagesToHistory(messages),
    structured_messages: messages,
    pending_actions: pendingActions,
    active_pending_action: pendingActions[0] ?? null,
    requires_user_input: pendingActions.length > 0,
    last_client_request_id: latestRun?.client_request_id ?? null,
    updated_at: result.updatedAt,
  };
}
