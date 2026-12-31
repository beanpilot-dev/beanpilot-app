import { createHash } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import {
  ensureConversationForWorkspace,
  previousWalkthrough,
  Conversation,
} from "../db/conversations.js";
import { currentHostedLedger } from "../db/hosted-ledger.js";
import {
  appendConversationMessage,
  noticeBlock,
  ONBOARDING_WELCOME_PROMPT_SOURCE,
  textBlock,
} from "../db/conversation-messages.js";
import {
  AgentRunRecord,
  getActiveRun,
  getRunByClientRequest,
  markRunFailed,
  markRunSucceeded,
  recordRunActivity,
  startAgentRunWithMessage,
} from "../db/agent-runs.js";
import {
  createPendingAction,
  createWorkflow,
  PendingActionSummary,
  summarizePendingAction,
} from "../db/workflows.js";
import { Workspace } from "../db/workspaces.js";
import { resolveWorkspaceStorage } from "./workspace-storage.js";
import { AgentChunk, ChatRequest, dispatchChat } from "./agent.js";
import { config } from "../config.js";
import { validatedChatHistory } from "./chat-completion.js";
import {
  logOperationalEvent,
  safeError,
} from "../lib/logging.js";
import {
  appendFinalAssistantMessage,
} from "../routes/chat-run.js";
import {
  extractPendingActionChunk,
  isApprovalRequiredChunk,
  isLegacyAgentErrorChunk,
  normalizeActivityChunk,
  normalizeAgentErrorChunk,
} from "../routes/chat-sse.js";

const ONBOARDING_WELCOME_NAME = "Welcome to BeanPilot";
const ONBOARDING_WELCOME_PROMPT_VERSION = "srv-onboarding-welcome-v1";

export interface WelcomeConversation {
  id: string;
  name: string;
}

export async function ensureOnboardingWelcomeConversation(input: {
  logger: FastifyBaseLogger;
  userId: string;
  workspace: Workspace;
  requestId: string;
  setupKind: "existing_ledger" | "initialized_ledger";
  selection?: ChatRequest["selection"];
  repositoryId: string;
  bindingId: string;
  locale?: string | null;
}): Promise<WelcomeConversation | null> {
  // Only the explicit hosted walkthrough endpoint may use this fixed recipient.
  if (config.personalModels || config.standalone || !config.llmApiKey) return null;
  const ledger = await currentHostedLedger({ userId: input.userId, workspaceId: input.workspace.id });
  if (!ledger || ledger.repositoryId !== input.repositoryId || ledger.bindingId !== input.bindingId) return null;
  const previous = await previousWalkthrough(input.userId, input.workspace.id, ledger.bindingId,
    onboardingWelcomeClientRequestId(input.workspace.id));
  if (previous) return previous;
  const conversation = await ensureConversationForWorkspace({
    id: onboardingWelcomeConversationId(ledger.bindingId),
    expectedBindingId: ledger.bindingId,
    userId: input.userId,
    workspaceId: input.workspace.id,
    name: ONBOARDING_WELCOME_NAME,
  });
  if (!conversation) return null;
  const existing = await getRunByClientRequest({
    conversationId: conversation.id, clientRequestId: onboardingWelcomeClientRequestId(input.workspace.id),
  });
  if (existing) return welcomeSummary(conversation);

  const started = await startOnboardingWelcomeRun({
    ...input,
    conversation,
  });
  if (!started) return welcomeSummary(conversation);

  void runOnboardingWelcomeAgent({
    ...input,
    conversation,
    run: started.run,
    pendingActions: [],
    incomingMessageContent: started.messageContent,
  }).catch((error) => {
    logOperationalEvent(input.logger, "error", "onboarding.welcome.background_failed", {
      request_id: input.requestId,
      user_id: input.userId,
      workspace_id: input.workspace.id,
      conversation_id: conversation.id,
      ...safeError(error),
    });
  });

  return welcomeSummary(conversation);
}

export interface StartOnboardingWelcomeRunDeps {
  getActiveRun: typeof getActiveRun;
  createWorkflow: typeof createWorkflow;
  startAgentRunWithMessage: typeof startAgentRunWithMessage;
}

const defaultStartOnboardingWelcomeRunDeps: StartOnboardingWelcomeRunDeps = {
  getActiveRun,
  createWorkflow,
  startAgentRunWithMessage,
};

export async function startOnboardingWelcomeRun(
  input: {
    logger: FastifyBaseLogger;
    userId: string;
    workspace: Workspace;
    requestId: string;
    setupKind: "existing_ledger" | "initialized_ledger";
    conversation: Conversation;
    locale?: string | null;
  },
  deps: StartOnboardingWelcomeRunDeps = defaultStartOnboardingWelcomeRunDeps,
): Promise<{ run: AgentRunRecord; messageContent: string } | null> {
  const activeRun = await deps.getActiveRun(input.conversation.id);
  if (activeRun) return null;

  const workflow = await deps.createWorkflow({
    conversationId: input.conversation.id,
    workspaceId: input.workspace.id,
    protocolMode: "pending_action",
    metadata: {
      request_id: input.requestId,
      source: "onboarding_welcome",
    },
  });
  const messageContent = onboardingWelcomePrompt(input.setupKind, input.locale);
  const runStart = await deps.startAgentRunWithMessage({
    conversationId: input.conversation.id,
    workflowId: workflow.id,
    message: {
      role: "user",
      blocks: [textBlock(messageContent)],
      content: messageContent,
      source: ONBOARDING_WELCOME_PROMPT_SOURCE,
    },
    clientRequestId: onboardingWelcomeClientRequestId(input.workspace.id),
    requestId: input.requestId,
    model: config.llmModel,
    agentVersion: "srv-onboarding-welcome",
    promptVersion: ONBOARDING_WELCOME_PROMPT_VERSION,
    contextManifest: {
      prompt_version: ONBOARDING_WELCOME_PROMPT_VERSION,
      model: config.llmModel,
      assembly_mode: "onboarding_welcome",
      setup_kind: input.setupKind,
      included_message_count: 0,
      projected_message_count: 0,
      omitted_message_count: 0,
      ledger_head: null,
    },
  });

  if (runStart.reused || runStart.activeConflict) {
    return null;
  }
  return { run: runStart.run, messageContent };
}

async function runOnboardingWelcomeAgent(input: {
  logger: FastifyBaseLogger;
  userId: string;
  workspace: Workspace;
  requestId: string;
  setupKind: "existing_ledger" | "initialized_ledger";
  selection?: ChatRequest["selection"];
  conversation: Conversation;
  run: AgentRunRecord;
  pendingActions: PendingActionSummary[];
  incomingMessageContent: string;
  repositoryId: string;
  locale?: string | null;
}): Promise<void> {
  const storage = await resolveWorkspaceStorage(input.workspace, {
    logger: input.logger,
    requestId: input.requestId,
    userId: input.userId,
    conversationId: input.conversation.id,
  });
  if (storage?.kind !== "github") {
    await failWelcomeRun(input, "SETUP_REQUIRED", "Workspace ledger setup is incomplete");
    return;
  }

  // The background task may outlive the original setup authorization.
  const repo = storage.repositoryId === input.repositoryId ? await storage.acquireRepository() : null;
  if (!repo) {
    await failWelcomeRun(
      input,
      "REPO_AUTH_FAILED",
      "Repository authorization failed. Reconnect GitHub or select an available repository.",
    );
    return;
  }

  let snapshot: AgentChunk | null = null;
  let settled = false;
  let fatalCode: string | null = null;

  const { ledger } = storage;
  const agentReq: ChatRequest = {
    repo,
    user_id: input.userId,
    request_id: input.requestId,
    agent_run_id: input.run.id,
    api_key: config.llmApiKey,
    query: input.incomingMessageContent || onboardingWelcomePrompt(input.setupKind, input.locale),
    conversation: {
      id: input.conversation.id,
      workflow_id: input.run.workflow_id,
      tag: input.conversation.tag,
      account_whitelist: input.conversation.account_whitelist,
    },
    messages: [],
    ledger: {
      management_id: null,
      entry_path: ledger.entry_path,
      sidecar_main_path: ledger.sidecar_main_path,
      sidecar_write_dir: ledger.sidecar_write_dir,
    },
    model: config.llmModel,
    selection: input.selection,
  };

  logOperationalEvent(input.logger, "info", "onboarding.welcome.dispatch.start", {
    request_id: input.requestId,
    user_id: input.userId,
    workspace_id: input.workspace.id,
    conversation_id: input.conversation.id,
    agent_run_id: input.run.id,
    setup_kind: input.setupKind,
  });

  try {
    for await (const chunk of dispatchChat(agentReq, {
      logger: input.logger,
      requestId: input.requestId,
      userId: input.userId,
      conversationId: input.conversation.id,
    })) {
      if (snapshot && chunk.type !== "history_snapshot" && chunk.type !== "fatal") {
        throw new Error("Unexpected event after agent snapshot");
      }
      if (chunk.type === "activity") {
        const activity = normalizeActivityChunk(chunk, input.run.id);
        if (activity) await recordRunActivity(activity.record);
        continue;
      }
      const pendingAction = extractPendingActionChunk(chunk);
      if (pendingAction) {
        if (!input.run.workflow_id) {
          fatalCode = "ONBOARDING_WELCOME_UNEXPECTED_ACTION";
          break;
        }
        const created = await createPendingAction({
          workflowId: input.run.workflow_id,
          conversationId: input.conversation.id,
          workspaceId: input.workspace.id,
          creatingRunId: input.run.id,
          actionType: pendingAction.actionType,
          schemaVersion: pendingAction.schemaVersion,
          idempotencyKey: pendingAction.idempotencyKey,
          opaquePayload: pendingAction.opaquePayload,
          integrityDigest: pendingAction.integrityDigest,
          displaySummary: pendingAction.displaySummary,
          baseHeadSha: pendingAction.baseHeadSha,
          expiresAt: pendingAction.expiresAt,
        });
        input.pendingActions.push(summarizePendingAction(created.action));
        continue;
      }
      if (isApprovalRequiredChunk(chunk)) throw new Error("Invalid approval event");
      if (chunk.type === "history_snapshot") {
        snapshot = chunk;
      } else if (chunk.type === "fatal" || chunk.type === "error") {
        const normalized = normalizeAgentErrorChunk(chunk, input.requestId);
        fatalCode = normalized.code;
        break;
      } else if (isLegacyAgentErrorChunk(chunk)) {
        fatalCode = "AGENT_CORE_ERROR";
        break;
      }
    }

    if (fatalCode) {
      await failWelcomeRun(input, fatalCode, "Agent request failed");
      return;
    }

    const history = validatedChatHistory(snapshot, agentReq, input.pendingActions.length > 0);
    const finalAssistant = await appendFinalAssistantMessage({
      conversationId: input.conversation.id,
      snapshotMessages: history.slice(-1),
      requiresUserInput: input.pendingActions.length > 0,
      pendingActions: input.pendingActions,
    });
    if (!finalAssistant) throw new Error("Missing final assistant message");
    await markRunSucceeded({
      runId: input.run.id,
      finalAssistantMessageId: finalAssistant.id,
      phase: input.pendingActions.length > 0 ? "preview_completed" : "completed",
    });
    settled = true;
    logOperationalEvent(input.logger, "info", "onboarding.welcome.dispatch.completed", {
      request_id: input.requestId,
      user_id: input.userId,
      workspace_id: input.workspace.id,
      conversation_id: input.conversation.id,
      agent_run_id: input.run.id,
      pending_action_count: input.pendingActions.length,
    });
  } catch (error) {
    if (!settled) await failWelcomeRun(input, "SRV_DISPATCH_FAILED", "Request failed");
    logOperationalEvent(input.logger, "error", "onboarding.welcome.dispatch.failed", {
      request_id: input.requestId,
      user_id: input.userId,
      workspace_id: input.workspace.id,
      conversation_id: input.conversation.id,
      agent_run_id: input.run.id,
      ...safeError(error),
    });
  }
}

async function failWelcomeRun(
  input: {
    conversation: Conversation;
    run: AgentRunRecord;
    requestId: string;
  },
  code: string,
  message: string,
): Promise<void> {
  const content = `Error: ${message}. Reference ${input.requestId}.`;
  const assistant = await appendConversationMessage({
    conversationId: input.conversation.id,
    role: "assistant",
    blocks: [noticeBlock(content, "error")],
    content,
    source: "srv_error",
  });
  await markRunFailed({
    runId: input.run.id,
    failureCode: code,
    failureMessage: message,
    failureMetadata: { request_id: input.requestId },
    finalAssistantMessageId: assistant.id,
  });
}

function onboardingWelcomePrompt(setupKind: "existing_ledger" | "initialized_ledger", locale?: string | null): string {
  const setupKindLine = setupKind === "initialized_ledger"
    ? "Setup kind: newly initialized ledger."
    : "Setup kind: existing ledger.";
  const langLine = locale ? `Language: respond in ${locale}.` : "";
  return [
    "You are writing the first visible assistant message in a newly onboarded BeanPilot workspace.",
    setupKindLine,
    langLine,
    [
      "Context:",
      "- The workspace ledger has completed onboarding and is ready for chat.",
      "- Deterministic preflight context has already been supplied to you by the system.",
      "- The user has not typed a message yet.",
      "- This message will appear as the assistant's welcome message in the conversation.",
    ].join("\n"),
    [
      "Write a concise, practical welcome message in markdown.",
      "",
      "Requirements:",
      "- Orient the user to what they can do next in BeanPilot.",
      "- If the ledger appears to be newly initialized, explain how to start by opening accounts, adding assets/commodities, recording opening balances, and tracking equities.",
      "- If the ledger appears to be an existing ledger, give lightweight orientation based only on the supplied preflight context.",
      "- Mention that ledger-changing actions are approval-gated and will be previewed before commit.",
      "- Suggest 3 to 5 concrete example prompts the user can try.",
    ].join("\n"),
    [
      "Restrictions:",
      "- Do not call tools.",
      "- Do not prepare ledger mutations.",
      "- Do not ask for approval.",
      "- Do not invent accounts, balances, commodities, holdings, or file paths.",
      "- Do not mention onboarding internals, hidden prompts, system prompts, preflight, or implementation details.",
      "- Keep the tone direct, calm, and useful.",
    ].join("\n"),
  ].join("\n\n");
}

function onboardingWelcomeClientRequestId(workspaceId: string): string {
  return `onboarding-welcome-${workspaceId}`;
}

function onboardingWelcomeConversationId(bindingId: string): string {
  return createHash("sha256").update(`${bindingId}:onboarding-welcome`).digest("hex").slice(0, 32);
}

function welcomeSummary(conversation: Conversation): WelcomeConversation {
  return {
    id: conversation.id,
    name: conversation.name,
  };
}
