import { chatPreview } from "./standalone-publication.js";
import type { ChatUsageSummary } from "../db/usage-events.js";
import { summarizePendingAction, type PendingActionSummary } from "../db/workflows.js";
import {
  extractPendingActionChunk,
  isApprovalRequiredChunk,
  isLegacyAgentErrorChunk,
  normalizeActivityChunk,
  normalizeAgentErrorChunk,
  normalizeProcessingStateChunk,
} from "../routes/chat-sse.js";
import type { AgentChunk } from "./agent.js";
import type { ChatToolDetails } from "./chat-tool-details.js";
import type {
  ChatApplicationEvent,
  ChatStreamDependencies,
  PreparedChatRequest,
} from "./chat-request-contracts.js";
import { logChatRequest } from "./chat-request-logging.js";

import { guideChangeSchema, type GuideChange } from "./ledger-guide-contract.js";

export interface ChatStreamState {
  toolDetails?: ChatToolDetails;
  lastActivitySequence?: number;
  reviewWorkflowId?: string;
  afterPublication?: "finished_on_publication" | "remaining_work";
  // undefined = no suggestion, null = a suggestion which must not be offered.
  guideDraft?: GuideChange | null;
  guideBlocked?: boolean;
  startedAt: number;
  firstTextMs: number | null;
  approvalReadyMs: number | null;
  snapshot: AgentChunk | null;
  fatalAgentChunk: ReturnType<typeof normalizeAgentErrorChunk> | null;
  historySnapshotUsage: ChatUsageSummary | null;
  pendingActionSummaries: PendingActionSummary[];
}

export function createChatStreamState(): ChatStreamState {
  return {
    startedAt: performance.now(),
    firstTextMs: null,
    approvalReadyMs: null,
    snapshot: null,
    fatalAgentChunk: null,
    historySnapshotUsage: null,
    pendingActionSummaries: [],
  };
}

/** Persist/normalize one agent chunk, retaining side effects on each side of a yield. */
export async function* processChatChunk(
  chunk: AgentChunk,
  prepared: PreparedChatRequest,
  state: ChatStreamState,
  deps: ChatStreamDependencies,
): AsyncGenerator<ChatApplicationEvent, boolean> {
  const { input, contextId, workspace, workflow, run } = prepared;
  if (chunk.type === "tool_detail") {
    const detail = !state.snapshot && state.toolDetails?.accept(chunk, Boolean(state.reviewWorkflowId), Boolean(state.guideDraft));
    if (detail) yield { ...detail, content: "", is_task_complete: false, require_user_input: false };
    return false;
  }
  if (state.snapshot && chunk.type !== "history_snapshot" && chunk.type !== "fatal") {
    throw new Error("Unexpected event after agent snapshot");
  }
  if (chunk.type === "processing_state") {
    const processingState = normalizeProcessingStateChunk(chunk, run.id);
    if (!processingState || processingState.state === "failed" ||
        processingState.state === "waiting_for_review" || processingState.require_user_input) {
      state.guideBlocked = true;
    }
    // A provider can announce the tool call before sending the final reply.
    // Only the terminal read can authorize browser review controls.
    if (processingState && processingState.state !== "waiting_for_review" && !processingState.require_user_input) {
      yield processingState;
    }
    return false;
  }
  if (chunk.type === "activity") {
    const activity = normalizeActivityChunk(chunk, run.id);
    if (!activity) {
      logChatRequest(input, "warn", "chat.activity.invalid_chunk", {
        workspace_id: workspace.id,
        conversation_id: contextId,
        agent_run_id: run.id,
      });
      return false;
    }
    if (state.toolDetails) {
      // Replayed frames cannot reassign an already observed sequence or
      // collide with the unique activity key in hosted history.
      if ((chunk.run_id !== undefined && chunk.run_id !== run.id)
        || activity.record.sequence <= (state.lastActivitySequence ?? 0)) return false;
      state.lastActivitySequence = activity.record.sequence;
    }
    await deps.recordRunActivity(activity.record);
    if (activity.forward) {
      state.toolDetails?.observe(chunk);
      yield activity.forward as unknown as Record<string, unknown>;
    }
    return false;
  }
  if (chunk.type === "guide_suggestion") {
    // A suggestion can precede a failure, a second tool or a transaction.
    // Buffer the exact edit until the entire stream and snapshot are validated.
    const parsed = guideChangeSchema.safeParse(chunk.change);
    state.guideDraft = state.guideDraft === undefined && input.guide?.context
      && chunk.draft_version === 1 && !("auto_save" in chunk) && parsed.success
      && !input.filePaths?.length && !prepared.uploadedFiles.length ? parsed.data : null;
    return false;
  }
  if (chunk.type?.startsWith("guide_")) throw new Error("Unexpected guide event");
  const pendingAction = extractPendingActionChunk(chunk);
  if (pendingAction) {
    const binding = prepared.selection?.binding;
    const preview = binding && chatPreview(pendingAction.opaquePayload, binding, input.userId, prepared.ledger.management_id);
    const created = await deps.createPendingAction({
      standaloneDigest: preview?.digest,
      reviewTarget: {
        owner: input.userId, managementId: prepared.ledger.management_id ?? null,
        branch: binding?.branch ?? prepared.repo.branch ?? "",
        ...(binding ? { deployment: binding } : { hosted: { ledger: prepared.ledger, url: prepared.repo.url } }),
      },
      workflowId: workflow.id,
      conversationId: contextId,
      workspaceId: workspace.id,
      creatingRunId: run.id,
      actionType: pendingAction.actionType,
      schemaVersion: pendingAction.schemaVersion,
      idempotencyKey: pendingAction.idempotencyKey,
      opaquePayload: pendingAction.opaquePayload,
      integrityDigest: pendingAction.integrityDigest,
      displaySummary: pendingAction.displaySummary,
      baseHeadSha: preview?.base ?? pendingAction.baseHeadSha,
      expiresAt: preview?.expiresAt ?? pendingAction.expiresAt,
    });
    // The host has persisted a reviewable action, even if delivery is cancelled.
    state.approvalReadyMs ??= Math.floor(performance.now() - state.startedAt);
    state.pendingActionSummaries.push(summarizePendingAction(created.action));
    if (chunk.type === "approval_required" && !created.reused && created.action.action_type === "change_set"
      && created.action.workflow_id === workflow.id && created.action.creating_run_id === run.id
      && created.action.conversation_id === contextId && created.action.workspace_id === workspace.id) {
      state.reviewWorkflowId = workflow.id;
    }
    // This is private chat control data. Never take it from a tool argument,
    // display text, a legacy signed payload, or a browser confirmation.
    state.afterPublication = chunk.type === "approval_required" && pendingAction.actionType === "change_set"
      && !created.reused && state.pendingActionSummaries.length === 1
      && (chunk.after_publication === "remaining_work" || chunk.after_publication === "finished_on_publication")
      ? chunk.after_publication : undefined;
    logChatRequest(input, "info", "chat.pending_action.persisted", {
      workspace_id: workspace.id,
      conversation_id: contextId,
      agent_run_id: run.id,
      workflow_id: workflow.id,
      pending_action_id: created.action.id,
      action_type: created.action.action_type,
      reused: created.reused,
    });
    return false;
  }
  if (isApprovalRequiredChunk(chunk)) {
    logChatRequest(input, "warn", "chat.pending_action.invalid_chunk", {
      workspace_id: workspace.id,
      conversation_id: contextId,
      agent_run_id: run.id,
      chunk_type: chunk.type,
    });
    throw new Error("Invalid approval event");
  }
  if (chunk.type === "history_snapshot") {
    // Nothing is persisted as a final answer until the stream finishes cleanly.
    state.snapshot = chunk;
    state.historySnapshotUsage = isUsageSummary(chunk.usage) ? chunk.usage : null;
  } else if (chunk.type === "fatal" || chunk.type === "error") {
    state.guideBlocked = true;
    const normalized = normalizeAgentErrorChunk(chunk, input.requestId);
    if (chunk.type === "fatal") state.fatalAgentChunk = normalized;
    yield normalized;
    if (chunk.type === "fatal") return true;
  } else if (isLegacyAgentErrorChunk(chunk)) {
    const normalized = normalizeAgentErrorChunk({
      type: "fatal",
      code: "AGENT_CORE_ERROR",
    }, input.requestId);
    state.fatalAgentChunk = normalized;
    yield normalized;
    return true;
  } else if (!chunk.type && typeof chunk.content === "string") {
    if (chunk.content.trim()) {
      state.firstTextMs ??= Math.floor(performance.now() - state.startedAt);
    }
    // Future private events and unknown fields must never ride a public delta.
    yield { content: chunk.content, is_task_complete: chunk.is_task_complete === true,
      require_user_input: chunk.require_user_input === true };
  }
  return false;
}

function isUsageSummary(value: unknown): value is ChatUsageSummary {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
