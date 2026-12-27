import type { AgentRunRecord } from "../db/agent-runs.js";
import {
  listConversationMessages,
  readMessagePage,
  structuredMessagesToHistory,
} from "../db/conversation-messages.js";
import { listActivePendingActions } from "../db/workflows.js";

// Read runs before messages so a completed run's final reply is already committed.
export async function readConversationTimeline(
  conversationId: string,
  latestRun: AgentRunRecord | undefined,
  cursor?: { after: number; limit: number },
) {
  const [result, pendingActions] = await Promise.all([
    cursor
      ? readMessagePage(conversationId, cursor.after, cursor.limit)
      : listConversationMessages(conversationId).then((messages) => ({
        messages, page: undefined, updatedAt: messages.at(-1)?.updated_at ?? null,
      })),
    listActivePendingActions(conversationId),
  ]);
  return {
    ...(result.page ? { history_page: result.page } : {}),
    messages: result.page ? [] : structuredMessagesToHistory(result.messages),
    structured_messages: result.messages,
    pending_actions: pendingActions,
    active_pending_action: pendingActions[0] ?? null,
    requires_user_input: pendingActions.length > 0,
    last_client_request_id: latestRun?.client_request_id ?? null,
    updated_at: result.updatedAt,
  };
}
