import { config } from "../config.js";
import { RunClosed, refreshChatRun, type AgentRunRecord } from "../db/agent-runs.js";
import { noticeBlock } from "../db/conversation-messages.js";
import type { ChatUsageSummary } from "../db/usage-events.js";
import type { PendingActionSummary } from "../db/workflows.js";
import { logOperationalEvent, safeError } from "../lib/logging.js";
import { buildProcessingState, deriveTerminalLedgerMutationState } from "../routes/chat-sse.js";
import type { AgentChunk, ChatRequest } from "./agent.js";
import type {
  ChatApplicationEvent,
  ChatStreamDependencies,
  PreparedChatRequest,
} from "./chat-request-contracts.js";
import { logChatRequest } from "./chat-request-logging.js";
import { validatedChatHistory } from "./chat-completion.js";
import { createChatStreamState, processChatChunk, type ChatStreamState } from "./chat-stream-events.js";
import { chatToolDetails } from "./chat-tool-details.js";
import { retainToolDetails } from "../db/tool-details.js";
import { withToolActivities } from "./run-summary.js";
import { resolveHostedMcpTarget } from "./mcp-connections.js";
import { ModelError } from "./personal-vault.js";
import { suggestGuide } from "./guide-reviews.js";
import { guideConflict } from "./guide-context.js";

class LedgerChanged extends Error {}

function ledgerChangedEvent(requestId: string): ChatApplicationEvent {
  return {
    type: "fatal", code: "REPO_AUTH_FAILED", message: "Ledger selection changed",
    request_id: requestId, content: `Ledger selection changed. Reference ${requestId}.`,
    is_task_complete: true, require_user_input: false,
  };
}

function projectedApprovals(
  expected: PendingActionSummary[], events: ChatApplicationEvent[], run: AgentRunRecord,
): PendingActionSummary[] {
  if (!expected.length || run.status !== "succeeded") return [];
  const visible = events.find(event => event.type === "run_status")?.pending_actions;
  if (!Array.isArray(visible)) return [];
  const group: PendingActionSummary[] = visible.filter(action => action.workflow_id === expected[0].workflow_id);
  const digests = new Map(expected.map(action => [action.id, action.payload_digest]));
  if (group.length !== expected.length || digests.size !== group.length
    || group.some(action => action.state !== "active" || action.payload_digest !== digests.get(action.id))) return [];
  return group;
}

// Keep the draft and review entirely on the original guide path. Only an
// actual host review can confirm a successful private guide tool event.
async function guideDelivery(
  prepared: PreparedChatRequest, state: ChatStreamState, terminalRun: AgentRunRecord, sequence?: number,
): Promise<ChatApplicationEvent | undefined> {
  if (prepared.resumeAfterPublication || state.guideDraft === undefined
    || state.fatalAgentChunk || state.pendingActionSummaries.length) return;
  const { input, selection } = prepared;
  const messageId = terminalRun.final_assistant_message_id;
  const skipped = { type: "guide_skipped", content: "", require_user_input: false };
  if (!state.guideDraft || state.guideBlocked || !input.guide || !selection || !messageId || !sequence) return skipped;
  try {
    return await suggestGuide(input.userId, input.requestId, input.guide, state.guideDraft, {
      conversationId: prepared.contextId, messageId, sequence, runId: prepared.run.id,
      recipient: input.guide.recipient, revision: selection.revision,
    });
  } catch {
    return skipped;
  }
}

export function startChatRunHeartbeat(runId: string, onError: () => void) {
  const heartbeat = setInterval(() => {
    void refreshChatRun(runId).then(active => {
      if (!active) clearInterval(heartbeat);
    }).catch(onError);
  }, 30_000);
  heartbeat.unref();
  return () => clearInterval(heartbeat);
}

export async function* streamChatRequest(prepared: PreparedChatRequest, deps: ChatStreamDependencies): AsyncGenerator<ChatApplicationEvent> {
  // Follow-ups already hold a lease through preparation and streaming.
  if (config.demo || prepared.resumeAfterPublication) return yield* deliverChat(prepared, deps);
  const stop = startChatRunHeartbeat(prepared.run.id,
    () => logChatRequest(prepared.input, "warn", "chat.heartbeat_failed", { agent_run_id: prepared.run.id }));
  try {
    return yield* deliverChat(prepared, deps);
  } finally {
    stop();
  }
}

async function* deliverChat(prepared: PreparedChatRequest, deps: ChatStreamDependencies): AsyncGenerator<ChatApplicationEvent> {
  const events = streamChatTurn(prepared, deps);
  if (!prepared.isLedgerCurrent) return yield* events;

  // The consumer can pause at any yield, including between a review notice
  // and its preview, or between a run status and its full history. Check at
  // delivery, even when Core or the database has already buffered the data.
  let interrupted = false;
  for await (const event of events) {
    if (!await prepared.isLedgerCurrent()) {
      if (event.type === "run_status" || event.type === "history_snapshot"
        || String(event.type).startsWith("guide_")) return;
      interrupted = true;
      break;
    }
    yield event;
  }
  // Close the underlying turn before yielding the sanitized failure.
  if (interrupted) yield ledgerChangedEvent(prepared.input.requestId);
}

async function* streamChatTurn(prepared: PreparedChatRequest, deps: ChatStreamDependencies): AsyncGenerator<ChatApplicationEvent> {
  const {
    input,
    contextId,
    providedContextId,
    message,
    workspace,
    conversation,
    run,
    ledger,
    repo,
  } = prepared;
  const state = createChatStreamState();
  let outcome: "succeeded" | "failed" | "incomplete" = "incomplete";
  let iterator: AsyncGenerator<AgentChunk> | undefined;

  let touched = false;
  const touchOnce = async (): Promise<void> => {
    if (touched) return;
    await deps.touchConversation(contextId);
    touched = true;
  };

  try {
    // Both dispatches carry private text. The owner record may still identify
    // an earlier deployment after an operator changes the Core's origin.
    const selection = prepared.selection;
    if (config.standalone || selection?.binding) {
      if (!config.standalone || selection?.source !== "personal" || !selection.binding
        || selection.userId !== input.userId || selection.workspaceId !== workspace.id
        || await deps.checkStandaloneWorkspace(input.userId, input.requestId, selection.binding) !== "ready") {
        throw new Error("Standalone workspace unavailable");
      }
    }
    const guide = input.guide;
    if (guide && !config.standalone) {
      const current = await resolveHostedMcpTarget(input.userId, {
        requestId: input.requestId, workspaceId: workspace.id, repositoryId: guide.status.repositoryId,
      });
      if (!current || current.revision !== guide.status.configRevision
        || current.ledger.management_id !== guide.status.managementId
        || current.defaultBranch !== guide.status.branch
        || current.ledger.entry_path !== ledger.entry_path
        || current.ledger.sidecar_write_dir !== ledger.sidecar_write_dir
        || current.ledger.sidecar_main_path !== ledger.sidecar_main_path) guideConflict();
    }
    // The stream is lazy. Recheck before the title and again after the
    // initial event yields, before sending any prior messages to Core.
    if (!providedContextId && prepared.isLedgerCurrent && !await prepared.isLedgerCurrent()) {
      throw new LedgerChanged();
    }
    const titleUpdate = !providedContextId
      ? deps.generateTitle({
        logger: input.logger,
        logContext: input.logContext,
        requestId: input.requestId,
        userId: input.userId,
        workspaceId: workspace.id,
        conversationId: contextId,
        query: input.message,
        selection: prepared.selection,
      }).catch((error) => {
        logChatRequest(input, "warn", "chat.title.background_failed", {
          workspace_id: workspace.id,
          conversation_id: contextId,
          ...safeError(error),
        });
        return null;
      })
      : null;

    if (!providedContextId) {
      yield {
        type: "conversation_created",
        conversation,
        is_task_complete: false,
        require_user_input: false,
        content: "",
      };
    }
    yield buildProcessingState({ runId: run.id, state: "starting" });

    if (prepared.isLedgerCurrent && !await prepared.isLedgerCurrent()) throw new LedgerChanged();
    state.toolDetails = chatToolDetails(prepared);
    const agentRequest: ChatRequest = {
      ...(state.toolDetails && { toolDetailVersion: 1 }),
      repo,
      as_of: input.asOf,
      user_id: input.userId,
      request_id: input.requestId,
      agent_run_id: run.id,
      api_key: prepared.selection?.source === "personal" ? "" : deps.apiKey(),
      selection: prepared.selection,
      query: prepared.resumeAfterPublication ? null : message,
      ...(guide?.context && { guide_context: guide.context }),
      conversation: {
        id: contextId,
        workflow_id: prepared.workflow.id,
        tag: conversation.tag,
        account_whitelist: conversation.account_whitelist as string[] | null | undefined,
      },
      messages: prepared.priorForAgent,
      ...(prepared.resumeAfterPublication
        ? { resume_after_publication: prepared.resumeAfterPublication }
        : { uploaded_files: prepared.uploadedFiles }),
      ledger: {
        management_id: ledger.management_id,
        entry_path: ledger.entry_path,
        sidecar_main_path: ledger.sidecar_main_path,
        sidecar_write_dir: ledger.sidecar_write_dir,
      },
      model: prepared.selection?.model ?? deps.model,
    };

    logChatRequest(input, "info", "chat.dispatch.start", {
      workspace_id: workspace.id,
      conversation_id: contextId,
      agent_run_id: run.id,
      prior_message_count: prepared.priorForAgent.length,
      has_uploaded_files: Boolean(input.filePaths?.length),
    });

    iterator = deps.dispatchChat(agentRequest, {
      logger: input.logger,
      requestId: input.requestId,
      userId: input.userId,
      conversationId: contextId,
    });
    let pendingNext: Promise<IteratorResult<AgentChunk>> | null = null;
    let titleSent = false;

    while (true) {
      const nextChunk: Promise<IteratorResult<AgentChunk>> = (
        pendingNext ?? iterator.next()
      );
      pendingNext = null;
      const result = titleUpdate && !titleSent
        ? await Promise.race([
          nextChunk.then((value: IteratorResult<AgentChunk>) => ({
            kind: "chunk" as const,
            value,
          })),
          titleUpdate.then((value) => ({ kind: "title" as const, value })),
        ])
        : { kind: "chunk" as const, value: await nextChunk };

      if (result.kind === "title") {
        titleSent = true;
        pendingNext = nextChunk;
        if (result.value) {
          yield {
            type: "conversation_title_updated",
            conversation: result.value,
            is_task_complete: false,
            require_user_input: false,
            content: "",
          };
        }
        continue;
      }

      const { done, value: chunk } = result.value;
      if (done) break;
      const stop = yield* processChatChunk(chunk, prepared, state, deps);
      if (stop) break;
    }

    const hasPreview = state.pendingActionSummaries.length > 0;
    let terminalRun: AgentRunRecord;
    let answerSequence: number | undefined;
    if (state.fatalAgentChunk && prepared.resumeAfterPublication) {
      // The durable publication receipt remains authoritative. Never attach a
      // generic failure notice that could be mistaken for a failed publication.
      terminalRun = await deps.markRunFailed({
        runId: run.id, failureCode: "POST_APPROVAL_FAILED", failureMessage: "The follow-up failed after publication.",
        failureMetadata: { request_id: input.requestId, reason: state.fatalAgentChunk.code },
      });
    } else if (state.fatalAgentChunk) {
      const notice = await deps.appendConversationMessage({
        conversationId: contextId, authorRunId: run.id,
        role: "assistant",
        blocks: [noticeBlock(state.fatalAgentChunk.content, "error")],
        content: state.fatalAgentChunk.content,
        source: "agent_fatal",
      });
      await touchOnce();
      terminalRun = await deps.markRunFailed({
        runId: run.id,
        failureCode: state.fatalAgentChunk.code,
        failureMessage: state.fatalAgentChunk.message,
        failureMetadata: { request_id: input.requestId },
        finalAssistantMessageId: notice.id,
      });
    } else {
      const history = validatedChatHistory(state.snapshot, agentRequest, hasPreview);
      const answer = await deps.appendFinalAssistantMessage({
        conversationId: contextId, authorRunId: run.id,
        snapshotMessages: history.slice(-1),
        requiresUserInput: hasPreview,
        pendingActions: state.pendingActionSummaries,
      });
      if (!answer) throw new Error("Missing final assistant message");
      answerSequence = answer.sequence;
      await touchOnce();
      terminalRun = await deps.markRunSucceeded({
        runId: run.id,
        ...(!config.demo && state.afterPublication ? { afterPublication: state.afterPublication } : {}),
        finalAssistantMessageId: answer.id,
        phase: hasPreview ? "preview_completed" : "completed",
      });
    }
    outcome = state.fatalAgentChunk ? "failed" : "succeeded";
    await persistUsage(prepared, deps, state.fatalAgentChunk ? "failed" : "succeeded", state.historySnapshotUsage);
    const guideEvent = state.guideDraft !== undefined
      ? await guideDelivery(prepared, state, terminalRun, answerSequence) : undefined;
    // Read the authorized group once, after the entire reply has been
    // persisted. Never stream a partial legacy batch or a stale DB display.
    let events = await deps.buildRunEvents({
      contextId, run: terminalRun, requestId: input.requestId, incrementalHistory: input.incrementalHistory,
    });
    const approvals = projectedApprovals(state.pendingActionSummaries, events, terminalRun);
    const requiresUserInput = approvals.length > 0;
    if (state.toolDetails) {
      const workflowId = approvals.length === 1 && approvals[0].workflow_id === state.reviewWorkflowId
        && terminalRun.workflow_id === state.reviewWorkflowId ? state.reviewWorkflowId : null;
      const deferred = state.toolDetails.finish(workflowId, guideEvent?.type === "guide_review");
      if (selection?.binding && config.retainToolDetails && state.toolDetails.calls.length) {
        try {
          const activities = await retainToolDetails({
            userId: input.userId, workspaceId: workspace.id, conversationId: contextId, runId: run.id,
            binding: selection.binding,
          }, prepared.workflow.id, state.toolDetails.calls);
          events = withToolActivities(events, run.id, activities);
        } catch {
          // A database error can contain the failed SQL parameters. The turn
          // is already durable and must not be retried if optional storage fails.
          logChatRequest(input, "warn", "chat.tool_details.persist_failed", {
            workspace_id: workspace.id, conversation_id: contextId, agent_run_id: run.id,
          });
        }
      }
      if (deferred) yield { ...deferred, content: "", is_task_complete: false, require_user_input: false };
    }
    yield buildProcessingState({
      runId: run.id,
      state: state.fatalAgentChunk
        ? "failed"
        : requiresUserInput
          ? "waiting_for_review"
          : "completed",
      ledgerMutationState: deriveTerminalLedgerMutationState({
        failed: Boolean(state.fatalAgentChunk),
        hasPendingAction: requiresUserInput,
      }),
      outcomeSummary: state.fatalAgentChunk
        ? "The request failed before completion."
        : requiresUserInput
          ? "A proposal is ready for review."
          : "The request completed.",
      requiresUserAction: requiresUserInput,
      requireUserInput: requiresUserInput,
    });
    if (requiresUserInput) {
      yield {
        type: "approval_required",
        now: new Date().toISOString(),
        pending_action: approvals[0],
        active_pending_action: approvals[0],
        pending_actions: approvals,
        is_task_complete: false,
        require_user_input: true,
        content: "",
      };
    }
    for (const event of events) yield event;
    if (guideEvent) yield guideEvent;
    logChatRequest(input, "info", "chat.dispatch.completed", {
      workspace_id: workspace.id,
      conversation_id: contextId,
      agent_run_id: run.id,
      run_status: state.fatalAgentChunk ? "failed" : "succeeded",
    });
  } catch (error) {
    if (error instanceof RunClosed) {
      outcome = "failed";
      return;
    }
    const settled = outcome !== "incomplete";
    if (!settled && prepared.resumeAfterPublication) {
      await deps.markRunFailed({
        runId: run.id, failureCode: error instanceof LedgerChanged ? "POST_APPROVAL_PAUSED" : "POST_APPROVAL_FAILED",
        failureMessage: "The follow-up could not finish after publication.",
        failureMetadata: { request_id: input.requestId },
      });
      outcome = "failed";
      await persistUsage(prepared, deps, "failed", state.historySnapshotUsage);
      return;
    }
    if (!settled && error instanceof LedgerChanged) {
      logChatRequest(input, "warn", "chat.ledger.changed", {
        workspace_id: workspace.id, conversation_id: contextId, agent_run_id: run.id,
      });
      await deps.markRunFailed({
        runId: run.id, failureCode: "REPO_AUTH_FAILED", failureMessage: "Ledger selection changed",
        failureMetadata: { request_id: input.requestId },
      });
      outcome = "failed";
      await persistUsage(prepared, deps, "failed", null);
      yield ledgerChangedEvent(input.requestId);
      return;
    }
    logChatRequest(input, "error", settled ? "chat.terminal_delivery.failed" : "chat.dispatch.failed", {
      workspace_id: workspace.id,
      conversation_id: contextId,
      agent_run_id: run.id,
      ...safeError(error),
    });
    // Delivery failure after settlement must not rewrite a durable outcome.
    if (settled) return;
    const errorChunk = {
      is_task_complete: true,
      require_user_input: false,
      content: `Error: Request failed. Reference ${input.requestId}.`,
      type: "fatal",
      code: error instanceof ModelError && error.code === "model_guide_conflict"
        ? "MODEL_GUIDE_CONFLICT" : "SRV_DISPATCH_FAILED",
      message: "Request failed",
      request_id: input.requestId,
    };
    const notice = await deps.appendConversationMessage({
      conversationId: contextId, authorRunId: run.id,
      role: "assistant",
      blocks: [noticeBlock(errorChunk.content, "error")],
      content: errorChunk.content,
      source: "srv_error",
    });
    const terminalRun = await deps.markRunFailed({
      runId: run.id,
      failureCode: errorChunk.code,
      failureMessage: errorChunk.message,
      failureMetadata: { request_id: input.requestId },
      finalAssistantMessageId: notice.id,
    });
    outcome = "failed";
    await persistUsage(prepared, deps, "failed", state.historySnapshotUsage);
    yield errorChunk;
    await touchOnce();
    yield buildProcessingState({
      runId: run.id,
      state: "failed",
      ledgerMutationState: "read_only",
      outcomeSummary: "The request failed before completion.",
    });
    for (const event of await deps.buildRunEvents({
      contextId,
      run: terminalRun,
      requestId: input.requestId,
      incrementalHistory: input.incrementalHistory,
    })) yield event;
  } finally {
    // A fatal event or client cancellation can stop iteration before [DONE].
    void iterator?.return(undefined).catch(() => {});
    try {
      // An explicit iterator return bypasses catch. HTTP clients may disconnect
      // while the route continues consuming, which still takes the normal path.
      if (outcome === "incomplete") {
        await deps.markRunFailed({
          runId: run.id,
          failureCode: prepared.resumeAfterPublication ? "POST_APPROVAL_PAUSED" : "SRV_STREAM_INTERRUPTED",
          failureMessage: "Request interrupted before completion",
          failureMetadata: { request_id: input.requestId },
        });
        outcome = "failed";
        await persistUsage(prepared, deps, "failed", state.historySnapshotUsage);
      }
      await touchOnce();
    } finally {
      logOperationalEvent(input.logger, "info", "chat.delivery", {
        agent_run_id: run.id,
        request_id: input.requestId,
        outcome,
        first_text_ms: state.firstTextMs,
        approval_ready_ms: state.approvalReadyMs,
        duration_ms: Math.floor(performance.now() - state.startedAt),
      });
    }
  }
}

async function persistUsage(
  prepared: PreparedChatRequest,
  deps: ChatStreamDependencies,
  status: string,
  usage: ChatUsageSummary | null,
): Promise<void> {
  try {
    await deps.recordChatUsage({
      userId: prepared.input.userId,
      workspaceId: prepared.workspace.id,
      conversationId: prepared.contextId,
      agentRunId: prepared.run.id,
      requestId: prepared.input.requestId,
      model: prepared.selection?.model ?? deps.model,
      status,
      usage,
    });
  } catch (error) {
    logChatRequest(prepared.input, "warn", "usage.chat.persist_failed", {
      workspace_id: prepared.workspace.id,
      conversation_id: prepared.contextId,
      agent_run_id: prepared.run.id,
      ...safeError(error),
    });
  }
}
