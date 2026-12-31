import {
  AgentRunRecord,
  listRunActivitiesForRuns,
} from "../db/agent-runs.js";
import {
  ConversationBlock,
  ConversationMessageRecord,
  appendConversationMessage,
  listConversationMessages,
  markdownBlock,
  pendingActionSummaryBlock,
  structuredMessagesToHistory,
} from "../db/conversation-messages.js";
import {
  PendingActionSummary,
  listActivePendingActions,
} from "../db/workflows.js";
import { Conversation, getConversation, updateConversationNameIfCurrent } from "../db/conversations.js";
import { lastAssistantContent } from "../services/chat-completion.js";
import { readConversationProgress, visibleTimeline } from "../services/conversation-history.js";
import { dispatchConversationTitle } from "../services/agent.js";
import { config } from "../config.js";
import {
  logOperationalEvent,
  safeError,
} from "../lib/logging.js";
import { summarizeRun } from "./chat-sse.js";

export { lastAssistantContent };

export const TEMP_CONVERSATION_NAME = "Untitled conversation";

export async function generateAndPersistTitle(input: {
  selection?: import("../services/model-policy.js").ChatSelection;
  logger: Parameters<typeof logOperationalEvent>[0];
  logContext: Record<string, unknown>;
  requestId: string;
  userId: string;
  workspaceId: string;
  conversationId: string;
  query: string;
}): Promise<Conversation | null> {
  const result = await dispatchConversationTitle({
    user_id: input.userId,
    request_id: input.requestId,
    api_key: input.selection?.source === "personal" ? "" : config.llmApiKey,
    selection: input.selection,
    model: input.selection?.model ?? config.llmModel,
    query: input.query,
  }, {
    logger: input.logger,
    requestId: input.requestId,
    userId: input.userId,
    conversationId: input.conversationId,
  }).catch((err) => {
    logOperationalEvent(input.logger, "warn", "chat.title.dispatch_failed", {
      ...input.logContext,
      user_id: input.userId,
      workspace_id: input.workspaceId,
      conversation_id: input.conversationId,
      ...safeError(err),
    });
    return null;
  });

  const title = result?.ok && result.data?.status === "ok" ? result.data.title?.trim() : "";
  if (!title) {
    logOperationalEvent(input.logger, "warn", "chat.title.unavailable", {
      ...input.logContext,
      user_id: input.userId,
      workspace_id: input.workspaceId,
      conversation_id: input.conversationId,
      status_code: result?.status,
    });
    return null;
  }

  const updated = await updateConversationNameIfCurrent(
    input.conversationId,
    input.workspaceId,
    TEMP_CONVERSATION_NAME,
    title,
  );
  if (!updated) {
    logOperationalEvent(input.logger, "info", "chat.title.skipped", {
      ...input.logContext,
      user_id: input.userId,
      workspace_id: input.workspaceId,
      conversation_id: input.conversationId,
      reason: "name_changed",
    });
    return null;
  }

  logOperationalEvent(input.logger, "info", "chat.title.updated", {
    ...input.logContext,
    user_id: input.userId,
    workspace_id: input.workspaceId,
    conversation_id: input.conversationId,
    title_length: title.length,
  });
  return updated;
}

export async function buildRunEvents(input: {
  contextId: string;
  run: AgentRunRecord;
  requestId: string;
  incrementalHistory?: boolean;
}): Promise<Record<string, unknown>[]> {
  if (!await getConversation(input.contextId)) return [];
  const { runs, publication_states } = await readConversationProgress(input.contextId);
  const [activities, pending, history] = await Promise.all([
    listRunActivitiesForRuns(runs.map((run) => run.id)),
    listActivePendingActions(input.contextId),
    input.incrementalHistory ? undefined : listConversationMessages(input.contextId),
  ]);
  const { pendingActions, messages } = await visibleTimeline(input.contextId, pending, history ?? []);
  const summarize = (run: AgentRunRecord) =>
    summarizeRun(run, activities.filter((activity) => activity.run_id === run.id));
  const shared = {
    now: new Date().toISOString(),
    publication_states,
    agent_runs: runs.map(summarize),
    pending_actions: pendingActions,
    active_pending_action: findActivePendingAction(pendingActions),
    require_user_input: pendingActions.length > 0,
    content: "",
    request_id: input.requestId,
  };
  const status = {
    type: "run_status",
    run: summarize(input.run),
    is_task_complete: input.run.status !== "queued" && input.run.status !== "running",
    ...shared,
  };
  if (!history) return [status];
  return [status, {
    type: "history_snapshot",
    messages: structuredMessagesToHistory(messages),
    structured_messages: messages,
    is_task_complete: true,
    ...shared,
  }];
}

export async function appendFinalAssistantMessage(input: {
  conversationId: string;
  snapshotMessages: object[];
  authorRunId?: string;
  requiresUserInput: boolean;
  pendingActions?: PendingActionSummary[];
}): Promise<ConversationMessageRecord | null> {
  const activePendingActions = (input.pendingActions ?? []).filter((action) =>
    ["active", "claimed", "applying"].includes(action.state ?? ""),
  );
  const activePendingAction = activePendingActions[0] ?? null;
  const assistantContentFromSnapshot = lastAssistantContent(input.snapshotMessages);
  const assistantContent = assistantContentFromSnapshot
    ?? (activePendingAction ? pendingActionDisplayText(activePendingAction) : null);
  if (!assistantContent && activePendingActions.length === 0) return null;
  const content = assistantContent ?? "";
  const blocks: ConversationBlock[] = activePendingActions.length > 0
    ? [
      ...(content ? [markdownBlock(content)] : []),
      ...activePendingActions.map((action, index) =>
        pendingActionSummaryBlock(
          config.demo ? action : { ...action, display_summary: {} },
          !assistantContentFromSnapshot && activePendingActions.length === 1 && index === 0 ? content || null : null,
        ),
      ),
    ]
    : [markdownBlock(content)];
  return appendConversationMessage({
    authorRunId: input.authorRunId,
    conversationId: input.conversationId,
    role: "assistant",
    blocks,
    content: content || null,
    source: "agent",
  });
}

export function pendingActionDisplayText(action: PendingActionSummary): string | null {
  const display = action.display_summary;
  for (const value of [display.summary, display.description, display.title]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

export function findActivePendingAction(actions: PendingActionSummary[] = []): PendingActionSummary | null {
  return actions.find((action) => action.state === "active" || action.state === "claimed" || action.state === "applying") ?? actions[0] ?? null;
}
