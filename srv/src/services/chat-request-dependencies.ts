import { chooseForChat } from "./model-policy.js";
import { v4 as uuid } from "uuid";
import { config } from "../config.js";
import {
  getActiveRun,
  getRunByClientRequest,
  markRunFailed,
  markRunSucceeded,
  recordRunActivity,
  startAgentRunWithMessage,
} from "../db/agent-runs.js";
import { appendConversationMessage } from "../db/conversation-messages.js";
import { createConversation, getConversation, touchConversation } from "../db/conversations.js";
import { recordChatUsage } from "../db/usage-events.js";
import { requireOwnerWorkspace } from "../db/workspaces.js";
import { createPendingAction, createWorkflow } from "../db/workflows.js";
import {
  buildRunEvents,
  appendFinalAssistantMessage,
  generateAndPersistTitle,
} from "../routes/chat-run.js";
import { dispatchChat } from "./agent.js";
import { assembleConversationContext, loadContextWindow } from "./conversation-context.js";
import { resolveWorkspaceStorage } from "./workspace-storage.js";
import type { ChatRequestApplicationDependencies } from "./chat-request-contracts.js";

import { checkStandaloneWorkspace } from "./standalone-runtime.js";

export const defaultChatRequestApplicationDependencies: ChatRequestApplicationDependencies = {
  checkStandaloneWorkspace,
  chooseModel: chooseForChat,
  newContextId: () => uuid().replace(/-/g, ""),
  requireOwnerWorkspace,
  createConversation,
  getConversation,
  touchConversation,
  loadContextWindow,
  appendConversationMessage,
  getRunByClientRequest,
  getActiveRun,
  startAgentRunWithMessage,
  markRunFailed,
  markRunSucceeded,
  recordRunActivity,
  createWorkflow,
  createPendingAction,
  resolveWorkspaceStorage,
  assembleConversationContext,
  dispatchChat,
  generateTitle: generateAndPersistTitle,
  appendFinalAssistantMessage,
  buildRunEvents,
  recordChatUsage,
  model: config.llmModel,
  apiKey: () => config.llmApiKey,
};
