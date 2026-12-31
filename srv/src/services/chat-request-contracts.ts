import type { chooseForChat, ChatSelection } from "./model-policy.js";
import type { ChatGuide } from "./guide-context.js";
import type {
  AgentRunRecord,
  getActiveRun,
  getRunByClientRequest,
  markRunFailed,
  markRunSucceeded,
  recordRunActivity,
  startAgentRunWithMessage,
} from "../db/agent-runs.js";
import type {
  appendConversationMessage,
} from "../db/conversation-messages.js";
import type { Conversation, createConversation, getConversation, touchConversation } from "../db/conversations.js";
import type { recordChatUsage } from "../db/usage-events.js";
import type { requireOwnerWorkspace } from "../db/workspaces.js";
import type { createPendingAction, createWorkflow } from "../db/workflows.js";
import type { logOperationalEvent } from "../lib/logging.js";
import type {
  buildRunEvents,
  appendFinalAssistantMessage,
  generateAndPersistTitle,
} from "../routes/chat-run.js";
import type { dispatchChat, LedgerPayload, RepoInfo } from "./agent.js";
import type { readChatAttachments } from "./chat-attachments.js";
import type { assembleConversationContext, loadContextWindow } from "./conversation-context.js";
import type { resolveWorkspaceStorage } from "./workspace-storage.js";

export interface ChatRequestApplicationInput {
  userId: string;
  allowToolDetails?: boolean;
  asOf?: string;
  requestId: string;
  message: string;
  modelChoice?: unknown;
  guide?: ChatGuide;
  resolveGuide?: () => Promise<ChatGuide | undefined>;
  contextId?: string;
  filePaths?: string[];
  clientRequestId?: string;
  incrementalHistory?: boolean;
  logger: Parameters<typeof logOperationalEvent>[0];
  logContext: Record<string, unknown>;
}

export type ChatApplicationEvent = Readonly<Record<string, unknown>>;

export type ChatRequestApplicationResult =
  | {
    kind: "error";
    statusCode: number;
    body: { detail: string; code?: string; request_id: string };
  }
  | {
    kind: "stream";
    contextId: string;
    events: AsyncGenerator<ChatApplicationEvent>;
  };

export interface ChatRequestApplicationDependencies {
  checkStandaloneWorkspace: typeof import("./standalone-runtime.js").checkStandaloneWorkspace;
  chooseModel?: typeof chooseForChat;
  newContextId(): string;
  requireOwnerWorkspace: typeof requireOwnerWorkspace;
  createConversation: typeof createConversation;
  getConversation: typeof getConversation;
  touchConversation: typeof touchConversation;
  loadContextWindow: typeof loadContextWindow;
  appendConversationMessage: typeof appendConversationMessage;
  getRunByClientRequest: typeof getRunByClientRequest;
  getActiveRun: typeof getActiveRun;
  startAgentRunWithMessage: typeof startAgentRunWithMessage;
  markRunFailed: typeof markRunFailed;
  markRunSucceeded: typeof markRunSucceeded;
  recordRunActivity: typeof recordRunActivity;
  createWorkflow: typeof createWorkflow;
  createPendingAction: typeof createPendingAction;
  resolveWorkspaceStorage: typeof resolveWorkspaceStorage;
  assembleConversationContext: typeof assembleConversationContext;
  dispatchChat: typeof dispatchChat;
  generateTitle: typeof generateAndPersistTitle;
  appendFinalAssistantMessage: typeof appendFinalAssistantMessage;
  buildRunEvents: typeof buildRunEvents;
  recordChatUsage: typeof recordChatUsage;
  model: string;
  apiKey(): string;
}

export interface PreparedChatRequest {
  resumeAfterPublication?: { commit_sha: string };
  input: ChatRequestApplicationInput;
  contextId: string;
  providedContextId: boolean;
  message: string;
  uploadedFiles: Awaited<ReturnType<typeof readChatAttachments>>;
  workspace: Awaited<ReturnType<typeof requireOwnerWorkspace>>;
  conversation: Conversation;
  selection?: ChatSelection;
  priorForAgent: Awaited<ReturnType<typeof assembleConversationContext>>["messages"];
  workflow: Awaited<ReturnType<typeof createWorkflow>>;
  run: AgentRunRecord;
  ledger: LedgerPayload;
  repo: RepoInfo;
  isLedgerCurrent?(): Promise<boolean>;
}

export type ChatPreparationDependencies = Pick<ChatRequestApplicationDependencies,
  | "chooseModel" | "newContextId" | "requireOwnerWorkspace" | "createConversation" | "getConversation"
  | "loadContextWindow" | "getRunByClientRequest" | "getActiveRun"
  | "startAgentRunWithMessage" | "markRunFailed" | "createWorkflow" | "resolveWorkspaceStorage"
  | "assembleConversationContext" | "buildRunEvents" | "model"
>;

export type ChatStreamDependencies = Pick<ChatRequestApplicationDependencies,
  | "checkStandaloneWorkspace"
  | "touchConversation" | "appendConversationMessage"
  | "markRunFailed" | "markRunSucceeded" | "recordRunActivity" | "createPendingAction"
  | "dispatchChat" | "generateTitle" | "appendFinalAssistantMessage" | "buildRunEvents"
  | "recordChatUsage" | "model" | "apiKey"
>;
