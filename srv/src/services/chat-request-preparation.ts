import { config } from "../config.js";
import type { AgentRunRecord } from "../db/agent-runs.js";
import { textBlock } from "../db/conversation-messages.js";
import { TEMP_CONVERSATION_NAME } from "../routes/chat-run.js";
import { ChatAttachmentError, discardChatAttachments, readChatAttachments } from "./chat-attachments.js";
import { ModelError } from "./personal-vault.js";
import { logChatRequest } from "./chat-request-logging.js";
import { modelTargetId, modelBindingId } from "./model-policy.js";
import { bindingFingerprint, guideConflict } from "./guide-context.js";
import { followupScope } from "./chat-followup-policy.js";
import type {
  ChatApplicationEvent,
  ChatRequestApplicationInput,
  ChatRequestApplicationResult,
  ChatPreparationDependencies,
  PreparedChatRequest,
} from "./chat-request-contracts.js";

export async function prepareChatRequest(input: ChatRequestApplicationInput, deps: ChatPreparationDependencies): Promise<
  | { kind: "prepared"; value: PreparedChatRequest }
  | { kind: "result"; result: ChatRequestApplicationResult }
> {
  const providedContextId = Boolean(input.contextId);
  let contextId = input.contextId || deps.newContextId();
  const message = input.message;
  const clientRequestId = input.clientRequestId || null;

  const workspace = await deps.requireOwnerWorkspace(input.userId);
  let selection: PreparedChatRequest["selection"];
  let conversation = providedContextId
    ? await deps.getConversation(contextId)
    : null;
  if (providedContextId) {
    const ownsConversation = conversation && conversation.user_id === input.userId
      && conversation.workspace_id === workspace.id;
    if (!ownsConversation) {
      logChatRequest(input, "warn", "chat.conversation.not_found", { conversation_id: contextId });
      return preparationError(404, "Conversation not found", input.requestId);
    }
  } else {
    if (input.resolveGuide) input = { ...input, guide: await input.resolveGuide(), resolveGuide: undefined };
    selection = await deps.chooseModel?.(input.userId, contextId, false, input.modelChoice);
    conversation = selection ? await deps.getConversation(contextId)
      : await deps.createConversation(input.userId, TEMP_CONVERSATION_NAME);
    if (!conversation) return preparationError(409, "Conversation unavailable", input.requestId);
    contextId = conversation.id;
    logChatRequest(input, "info", "chat.conversation.created", {
      workspace_id: workspace.id,
      conversation_id: contextId,
    });
  }
  if (!conversation) throw new Error("Conversation preparation did not produce a record");

  if (clientRequestId) {
    const duplicateRun = await deps.getRunByClientRequest({
      conversationId: contextId,
      clientRequestId,
    });
    if (duplicateRun) {
      await discardChatAttachments(input.filePaths ?? [], config.uploadDir);
      logRunRecovery(input, workspace.id, contextId, duplicateRun, "idempotent_reuse");
      return recoveredResult(contextId, duplicateRun, input, deps);
    }
  }

  const activeRun = await deps.getActiveRun(contextId);
  if (activeRun) {
    await discardChatAttachments(input.filePaths ?? [], config.uploadDir);
    logRunRecovery(input, workspace.id, contextId, activeRun, "active_conflict");
    return recoveredResult(contextId, activeRun, input, deps);
  }

  // A retry can carry the initial model revision after the first send has
  // pinned it. Recover the existing run before fetching any new ledger data.
  if (input.resolveGuide) input = { ...input, guide: await input.resolveGuide(), resolveGuide: undefined };
  if (providedContextId) selection = await deps.chooseModel?.(input.userId, contextId, true, input.modelChoice);
  if (input.guide && (!selection || input.guide.recipient !== modelTargetId(selection)
    || input.guide.status.workspaceId !== workspace.id || conversation.account_whitelist?.length)) guideConflict();
  if (!config.enableChatAttachments && input.filePaths?.length) {
    await discardChatAttachments(input.filePaths, config.uploadDir);
    return preparationError(400, "Attachments are disabled", input.requestId);
  }
  let uploadedFiles: Awaited<ReturnType<typeof readChatAttachments>>;
  try {
    uploadedFiles = await readChatAttachments(input.filePaths ?? [], config.uploadDir, {
      textOnly: selection?.source === "personal", deferConsumption: true,
    });
  } catch (error) {
    const reason = error instanceof ChatAttachmentError ? error.code : "INVALID_PATH";
    logChatRequest(input, "warn", "chat.attachment.rejected", {
      workspace_id: workspace.id,
      reason,
    });
    if (reason === "TEXT_ONLY") {
      const code = "model_text_attachments_only";
      return { kind: "result", result: {
        kind: "error", statusCode: 415, body: { code, detail: code, request_id: input.requestId },
      } };
    }
    return preparationError(400, "Uploaded file could not be processed", input.requestId);
  }

  // The final binding check runs inside the transaction that accepts the
  // message. A rejected request must still be able to use its original uploads.
  let consume = true;
  let accepted: Awaited<ReturnType<typeof acceptTurn>>;
  try {
    accepted = await acceptTurn({ input, contextId, conversation, workspace, selection }, deps);
  } catch (error) {
    if (error instanceof ModelError && (error.code === "model_conflict" || error.code === "model_guide_conflict")) consume = false;
    throw error;
  } finally {
    if (consume) await discardChatAttachments(input.filePaths ?? [], config.uploadDir);
  }
  if (accepted.kind === "result") return accepted;
  const { storage, assembledContext, workflow, runStart } = accepted;

  if (runStart.reused) {
    logRunRecovery(input, workspace.id, contextId, runStart.run, "idempotent_reuse");
    return recoveredResult(contextId, runStart.run, input, deps);
  }
  if (runStart.activeConflict) {
    logRunRecovery(
      input,
      workspace.id,
      contextId,
      runStart.activeConflict,
      "active_conflict",
    );
    return recoveredResult(contextId, runStart.activeConflict, input, deps);
  }
  if (!runStart.message) throw new Error("Agent run started without a triggering message");

  const repo = await storage.acquireRepository();
  if (!repo) {
    logChatRequest(input, "warn", "chat.repo.unavailable", {
      workspace_id: workspace.id,
      conversation_id: contextId,
    });
    await deps.markRunFailed({
      runId: runStart.run.id,
      failureCode: "REPO_AUTH_FAILED",
      failureMessage: (
        "Repository authorization failed. Reconnect GitHub or select an available repository."
      ),
      failureMetadata: { request_id: input.requestId },
    });
    return preparationError(
      400,
      "Repository authorization failed. Reconnect GitHub or select an available repository.",
      input.requestId,
    );
  }

  return {
    kind: "prepared",
    value: {
      input,
      contextId,
      providedContextId,
      message,
      uploadedFiles,
      selection,
      workspace,
      conversation,
      priorForAgent: assembledContext.messages,
      workflow,
      run: runStart.run,
      ledger: storage.ledger,
      repo,
      isLedgerCurrent: storage.kind !== "ephemeral" ? storage.isLedgerCurrent : undefined,
    },
  };
}

async function acceptTurn(
  { input, contextId, conversation, workspace, selection }: Pick<PreparedChatRequest,
    "input" | "contextId" | "conversation" | "workspace" | "selection">,
  deps: ChatPreparationDependencies,
) {
  const { message } = input;
  const clientRequestId = input.clientRequestId || null;
  const model = selection?.model ?? deps.model;
  const storage = await deps.resolveWorkspaceStorage(workspace, {
    logger: input.logger,
    requestId: input.requestId,
    userId: input.userId,
    conversationId: contextId,
  });
  if (!storage) {
    logChatRequest(input, "warn", "chat.ledger_config.unavailable", {
      workspace_id: workspace.id,
      conversation_id: contextId,
    });
    return preparationError(400, "Workspace ledger setup is incomplete", input.requestId);
  }

  if (input.guide) {
    const { repositoryId, configRevision, branch } = input.guide.status;
    if (storage.kind === "ephemeral" ||
      (storage.kind === "github" && storage.repositoryId !== repositoryId) ||
      (storage.kind === "standalone" && modelBindingId(storage.binding) !== modelBindingId({
        source_id: repositoryId, config_version: configRevision, branch,
      }))) guideConflict();
  }
  const promptVersion = "srv-context-assembly-v1";
  const ledgerHead = { validated_head_sha: storage.ledger.validated_head_sha ?? null };
  const assembledContext = await deps.assembleConversationContext({
    conversationId: contextId, ...await deps.loadContextWindow(contextId), trigger: message, model, promptVersion, ledgerHead,
  });
  // Only a selection checked by the actual private chat worker proves the
  // original recipient. A separate capabilities lookup might hit another
  // worker. Unbound legacy requests can still publish but pause any follow-up.
  const policy = selection && input.asOf && storage.kind !== "ephemeral" ? {
    as_of: input.asOf, recipient: { id: modelTargetId(selection), revision: selection.revision },
    scope: followupScope(conversation, storage),
    guide: input.guide ? bindingFingerprint(input.guide.status) : null,
  } : null;
  const workflow = await deps.createWorkflow({
    conversationId: contextId,
    workspaceId: workspace.id,
    protocolMode: "pending_action",
    metadata: { request_id: input.requestId, source: "chat", ...(policy ? { followup: policy } : {}) },
  });
  const runStart = await deps.startAgentRunWithMessage({
    conversationId: contextId,
    workflowId: workflow.id,
    message: {
      role: "user",
      blocks: [textBlock(message)],
      content: message,
      source: "user",
    },
    clientRequestId,
    requestId: input.requestId,
    model,
    agentVersion: "srv-chat-dispatch",
    promptVersion,
    contextManifest: assembledContext.manifest,
    selection,
  });
  return { kind: "started" as const, storage, assembledContext, workflow, runStart };
}

async function recoveredResult(
  contextId: string,
  run: AgentRunRecord,
  input: ChatRequestApplicationInput,
  deps: ChatPreparationDependencies,
): Promise<{ kind: "result"; result: ChatRequestApplicationResult }> {
  async function* events(): AsyncGenerator<ChatApplicationEvent> {
    const recovered = await deps.buildRunEvents({
      contextId,
      run,
      requestId: input.requestId,
      incrementalHistory: input.incrementalHistory,
    });
    // A replay can start late or pause between status and a complete history.
    for (const event of recovered) {
      if ((await deps.getConversation(contextId))?.user_id !== input.userId) return;
      yield event;
    }
  }
  return { kind: "result", result: { kind: "stream", contextId, events: events() } };
}

function preparationError(
  statusCode: number,
  detail: string,
  requestId: string,
): { kind: "result"; result: ChatRequestApplicationResult } {
  return {
    kind: "result",
    result: { kind: "error", statusCode, body: { detail, request_id: requestId } },
  };
}

function logRunRecovery(
  input: ChatRequestApplicationInput,
  workspaceId: string,
  contextId: string,
  run: AgentRunRecord,
  reason: "idempotent_reuse" | "active_conflict",
): void {
  logChatRequest(input, reason === "active_conflict" ? "warn" : "info", `chat.run.${reason}`, {
    workspace_id: workspaceId,
    conversation_id: contextId,
    agent_run_id: run.id,
    ...(reason === "idempotent_reuse" ? { run_status: run.status } : {}),
  });
}
