import { config } from "../config.js";
import type { AgentRunRecord } from "../db/agent-runs.js";
import { noticeBlock } from "../db/conversation-messages.js";
import type { ChatUsageSummary } from "../db/usage-events.js";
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
import { createChatStreamState, processChatChunk } from "./chat-stream-events.js";
import { checkStandaloneWorkspace } from "./standalone-runtime.js";
import { resolveHostedMcpTarget } from "./mcp-connections.js";
import { ModelError } from "./personal-vault.js";
import { suggestGuide } from "./guide-reviews.js";
import { guideConflict } from "./guide-context.js";

export async function* streamChatRequest(prepared: PreparedChatRequest, deps: ChatStreamDependencies): AsyncGenerator<ChatApplicationEvent> {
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
        || await checkStandaloneWorkspace(input.userId, input.requestId, selection.binding) !== "ready") {
        throw new Error("Standalone workspace unavailable");
      }
    }
    const guide = input.guide;
    if (guide && !config.standalone) {
      const current = await resolveHostedMcpTarget(input.userId, {
        requestId: input.requestId, workspaceId: workspace.id, repositoryId: guide.status.repositoryId,
      });
      if (!current || current.revision !== guide.status.configRevision
        || (current.linked.repository.default_branch || "main") !== guide.status.branch
        || current.ledger.entry_path !== ledger.entry_path
        || current.ledger.sidecar_write_dir !== ledger.sidecar_write_dir
        || current.ledger.sidecar_main_path !== ledger.sidecar_main_path) guideConflict();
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

    const agentRequest: ChatRequest = {
      repo: { url: repo.url, token: repo.token },
      user_id: input.userId,
      request_id: input.requestId,
      agent_run_id: run.id,
      api_key: prepared.selection?.source === "personal" ? "" : deps.apiKey(),
      selection: prepared.selection,
      query: message,
      ...(guide?.context && { guide_context: guide.context }),
      conversation: {
        id: contextId,
        workflow_id: prepared.workflow.id,
        tag: conversation.tag,
        account_whitelist: conversation.account_whitelist as string[] | null | undefined,
      },
      messages: prepared.priorForAgent,
      uploaded_files: prepared.uploadedFiles,
      ledger: {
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

    const requiresUserInput = state.pendingActionSummaries.length > 0;
    let terminalRun: AgentRunRecord;
    let answerSequence: number | undefined;
    if (state.fatalAgentChunk) {
      const notice = await deps.appendConversationMessage({
        conversationId: contextId,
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
      const history = validatedChatHistory(state.snapshot, agentRequest, requiresUserInput);
      const answer = await deps.appendFinalAssistantMessage({
        conversationId: contextId,
        snapshotMessages: history.slice(-1),
        requiresUserInput,
        pendingActions: state.pendingActionSummaries,
      });
      if (!answer) throw new Error("Missing final assistant message");
      answerSequence = answer.sequence;
      await touchOnce();
      terminalRun = await deps.markRunSucceeded({
        runId: run.id,
        finalAssistantMessageId: answer.id,
        phase: requiresUserInput ? "preview_completed" : "completed",
      });
    }
    outcome = state.fatalAgentChunk ? "failed" : "succeeded";
    await persistUsage(prepared, deps, state.fatalAgentChunk ? "failed" : "succeeded", state.historySnapshotUsage);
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
    for (const event of await deps.buildRunEvents({
      contextId,
      run: terminalRun,
      requestId: input.requestId,
      incrementalHistory: input.incrementalHistory,
    })) yield event;
    // Suggestions are optional. Never turn them into a blocking transaction
    // approval, a persisted message, or a candidate on a failed turn.
    if (state.guideDraft !== undefined && !state.fatalAgentChunk && !requiresUserInput) {
      const messageId = terminalRun.final_assistant_message_id;
      if (state.guideDraft && !state.guideBlocked && input.guide && selection && messageId && answerSequence) {
        try {
          yield await suggestGuide(input.userId, input.requestId, input.guide, state.guideDraft, {
            conversationId: contextId, messageId, sequence: answerSequence, runId: run.id,
            recipient: input.guide.recipient, revision: selection.revision,
          });
        } catch {
          yield { type: "guide_skipped", content: "", require_user_input: false };
        }
      } else {
        yield { type: "guide_skipped", content: "", require_user_input: false };
      }
    }
    logChatRequest(input, "info", "chat.dispatch.completed", {
      workspace_id: workspace.id,
      conversation_id: contextId,
      agent_run_id: run.id,
      run_status: state.fatalAgentChunk ? "failed" : "succeeded",
    });
  } catch (error) {
    const settled = outcome !== "incomplete";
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
      conversationId: contextId,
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
          failureCode: "SRV_STREAM_INTERRUPTED",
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
