import nodeAssert from "node:assert/strict";
import { verifyToolDetails } from "./verify-tool-details.js";
import { queryDetail, toolActivity } from "./tool-detail-fixture.js";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config.js";
import { ledgerDay } from "../src/services/ledger-calendar.js";
import { ModelError } from "../src/services/personal-vault.js";
import { streamSSE, type AgentChunk } from "../src/services/agent.js";
import {
  ChatApplicationEvent,
  ChatRequestApplicationDependencies,
  ChatRequestApplicationService,
  defaultChatRequestApplicationDependencies,
} from "../src/services/chat-request.js";
import { createChatStreamState, processChatChunk } from "../src/services/chat-stream-events.js";
import type { ChatStreamDependencies, PreparedChatRequest } from "../src/services/chat-request-contracts.js";
import { reviewDecision, documentEdit } from "../src/services/guide-reviews.js";
import { AgentRunRecord } from "../src/db/agent-runs.js";
import { ConversationMessageRecord } from "../src/db/conversation-messages.js";
import { Conversation } from "../src/db/conversations.js";
import {
  PendingActionRecord,
  PendingActionSummary,
  summarizePendingAction,
  WorkflowRecord,
} from "../src/db/workflows.js";

const now = new Date().toISOString();
const workspace = { id: "workspace-1" };

function conversation(id = "conversation-1"): Conversation {
  return {
    id,
    user_id: "user-1",
    workspace_id: workspace.id,
    name: "Conversation",
    tag: null,
    account_whitelist: null,
    created_at: now,
    updated_at: now,
  };
}

function message(id: string, role: "user" | "assistant", content: string): ConversationMessageRecord {
  return {
    id,
    conversation_id: "conversation-1",
    sequence: role === "user" ? 1 : 2,
    role,
    blocks: [{ id: `${id}-block`, type: "text", text: content }],
    content,
    source: role === "user" ? "user" : "agent",
    created_at: now,
    updated_at: now,
  };
}

function run(overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return {
    id: "run-1",
    conversation_id: "conversation-1",
    workflow_id: "workflow-1",
    triggering_message_id: "message-user",
    triggering_action_id: null,
    final_assistant_message_id: null,
    status: "running",
    phase: "dispatching",
    client_request_id: "client-1",
    request_id: "request-1",
    agent_version: "verify",
    prompt_version: "verify",
    context_manifest: {},
    failure_code: null,
    failure_message: null,
    failure_metadata: {},
    started_at: now,
    ended_at: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function workflow(): WorkflowRecord {
  return {
    id: "workflow-1",
    conversation_id: "conversation-1",
    workspace_id: workspace.id,
    repository_id: null,
    protocol_mode: "pending_action",
    status: "active",
    created_by_run_id: null,
    superseded_by_workflow_id: null,
    metadata: {},
    created_at: now,
    updated_at: now,
    completed_at: null,
  };
}

function pendingAction(): PendingActionRecord {
  return {
    id: "pending-1",
    workflow_id: "workflow-1",
    conversation_id: "conversation-1",
    workspace_id: workspace.id,
    repository_id: null,
    creating_run_id: "run-1",
    supersedes_action_id: null,
    action_type: "commit_transaction",
    schema_version: "v1",
    protocol_mode: "pending_action",
    state: "active",
    idempotency_key: "pending-key",
    resolution_idempotency_key: null,
    claim_id: null,
    claim_attempt: 0,
    claimed_by_user_id: null,
    opaque_payload: { operation: "commit" },
    payload_digest: "a".repeat(64),
    integrity_digest: null,
    display_summary: { summary: "Prepared change" },
    base_head_sha: null,
    result_receipt: null,
    failure_code: null,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    claimed_at: null,
    lease_expires_at: null,
    reconciliation_required_at: null,
    resolved_at: null,
    created_at: now,
    updated_at: now,
  };
}

function dependencies(overrides: Partial<ChatRequestApplicationDependencies> = {}) {
  const messages: ConversationMessageRecord[] = [];
  const base: ChatRequestApplicationDependencies = {
    ...defaultChatRequestApplicationDependencies,
    chooseModel: async () => undefined,
    newContextId: () => "conversation-new",
    requireOwnerWorkspace: async () => workspace as never,
    createConversation: async () => conversation("conversation-new"),
    getConversation: async () => conversation(),
    touchConversation: async () => undefined,
    loadContextWindow: async () => ({ messages }),
    appendConversationMessage: async (input) => {
      const created = message(`message-${messages.length + 1}`, input.role as "user" | "assistant", input.content ?? "");
      messages.push(created);
      return created;
    },
    getRunByClientRequest: async () => null,
    getActiveRun: async () => null,
    startAgentRunWithMessage: async () => ({
      run: run(),
      message: message("message-user", "user", "hello"),
      reused: false,
      activeConflict: null,
    }),
    markRunFailed: async (input) => run({
      status: "failed",
      failure_code: input.failureCode,
      failure_message: input.failureMessage,
      phase: "failed",
    }),
    markRunSucceeded: async (input) => run({
      status: "succeeded",
      phase: input.phase ?? "completed",
    }),
    recordRunActivity: async () => undefined,
    createWorkflow: async () => workflow(),
    createPendingAction: async () => ({ action: pendingAction(), reused: false }),
    resolveWorkspaceStorage: async () => ({
      kind: "github",
      repositoryId: "fixture-repo",
      isLedgerCurrent: async () => true,
      ledger: {
        entry_path: "data/main.beancount",
        sidecar_main_path: "data/agent_inc/main.beancount",
        sidecar_write_dir: "data/agent_inc",
        validated_head_sha: "abcdef1",
      },
      acquireRepository: async () => ({ url: "redacted-repo", token: "redacted-token" }),
    }),
    assembleConversationContext: async () => ({ messages: [], manifest: {} }),
    dispatchChat: async function* () {
      yield { type: "history_snapshot", messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "Done" }] };
    },
    generateTitle: async () => conversation("conversation-new"),
    appendFinalAssistantMessage: async () => message("message-assistant", "assistant", "Done"),
    buildRunEvents: async ({ run: terminalRun }) => [{
      type: "run_status",
      pending_actions: terminalRun.phase === "preview_completed" ? [summarizePendingAction(pendingAction())] : [],
      run: { id: terminalRun.id, status: terminalRun.status, phase: terminalRun.phase },
    }],
    recordChatUsage: async () => undefined,
    model: "verify-model",
    apiKey: () => "redacted-key",
    ...overrides,
  };
  return base;
}

const logger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  fatal() {},
  trace() {},
  silent() {},
  child() { return this; },
  level: "info",
} as never;

const midnight = new Date("2026-12-31T16:00:00Z");
nodeAssert.equal(ledgerDay("Asia/Shanghai", midnight), "2027-01-01");
nodeAssert.equal(ledgerDay(undefined, midnight), "2026-12-31");
nodeAssert.equal(ledgerDay("America/Los_Angeles", new Date("2026-01-01T07:30:00Z")), "2025-12-31");
nodeAssert.equal(ledgerDay("America/Los_Angeles", new Date("2026-07-01T07:30:00Z")), "2026-07-01");
for (const invalid of ["", " ", "bad/zone", "2026-05-01", "x".repeat(256), null, 0, [], {}]) {
  nodeAssert.equal(ledgerDay(invalid, midnight), null);
}

const input = {
  userId: "user-1",
  requestId: "request-1",
  message: "hello",
  contextId: "conversation-1",
  clientRequestId: "client-1",
  logger,
  logContext: { request_id: "request-1" },
};

async function collect(result: Awaited<ReturnType<ChatRequestApplicationService["handle"]>>) {
  if (result.kind !== "stream") throw new Error(`Expected stream, got ${result.kind}`);
  const events: ChatApplicationEvent[] = [];
  for await (const event of result.events) events.push(event);
  return events;
}

const personal = {
  userId: input.userId, workspaceId: workspace.id, source: "personal" as const, bindingId: "hosted",
  provider: "openai", domain: "api.openai.com", model: "gpt-4o-mini", credential_version: "test", revision: "fixture",
};

{
  const { ledgerRuntimeSecret } = config;
  const observed: unknown[] = [];
  const capture = (event: unknown) => observed.push(event);
  const sessionLogger = { info: capture, warn: capture, error: capture, debug: capture } as typeof logger;
  const inspect = async (allowToolDetails: boolean, owner = input.userId, changed = false) => {
    let active = true;
    let requested = false;
    const service = new ChatRequestApplicationService(dependencies({
      chooseModel: async () => ({ ...personal, userId: owner }),
      requireOwnerWorkspace: async () => ({ ...workspace, storage_kind: "github" }) as never,
      resolveWorkspaceStorage: async () => ({
        kind: "github", repositoryId: "fixture",
        ledger: { entry_path: "", sidecar_main_path: "", sidecar_write_dir: "" },
        acquireRepository: async () => ({ url: "", token: "" }),
        isLedgerCurrent: async () => active,
      }),
      recordRunActivity: async activity => { observed.push(activity); },
      recordChatUsage: async usage => { observed.push(usage); },
      async *dispatchChat(request) {
        requested = request.toolDetailVersion === 1;
        const runId = request.agent_run_id!;
        yield toolActivity(runId, 1, "started");
        if (requested) {
          yield toolActivity("other-run", 2, "completed");
          yield toolActivity(runId, 1, "failed");
        }
        yield toolActivity(runId, 2, "completed");
        if (changed) active = false;
        yield { ...queryDetail(runId), content: "private raw chunk", is_task_complete: true };
        yield queryDetail(runId);
        yield { ...queryDetail(runId), type: "tool_detail_v2", content: "private raw chunk" };
        yield { type: "history_snapshot", messages: [
          { role: "user", content: "hello" }, { role: "assistant", content: "Done" },
        ] };
      },
    }));
    const events = await collect(await service.handle({ ...input, allowToolDetails, logger: sessionLogger }));
    nodeAssert.equal(requested, allowToolDetails && owner === input.userId);
    nodeAssert.deepEqual(events.filter(event => event.type === "activity").map(event => event.state),
      ["started", "completed"]);
    const details = events.filter(event => event.type === "tool_detail");
    nodeAssert.equal(details.length, requested && !changed ? 1 : 0);
    if (details.length) nodeAssert.deepEqual(details[0], {
      ...queryDetail("run-1"), content: "", is_task_complete: false, require_user_input: false,
    });
    nodeAssert.equal(events.some(event => event.type === "fatal"), changed);
    nodeAssert.doesNotMatch(JSON.stringify([...observed, ...events.filter(event => event.type !== "tool_detail")]),
      /FixtureOnly|SELECT account|private raw chunk/);
  };
  try {
    Object.assign(config, { ledgerRuntimeSecret: "fixture" });
    await inspect(true);
    await inspect(false);
    await inspect(true, "different");
    await inspect(true, input.userId, true);
  } finally {
    Object.assign(config, { ledgerRuntimeSecret });
  }
}

{
  const { standalone } = config;
  const checks: unknown[] = [];
  const binding = { source_id: "sha256:" + "a".repeat(64), branch: "main", config_version: "sha256:" + "b".repeat(64) };
  const dispatched: string[] = [];
  const service = new ChatRequestApplicationService(dependencies({
    chooseModel: async () => ({ ...personal, binding, bindingId: "standalone" }),
    checkStandaloneWorkspace: async (owner, request, bound) => {
      checks.push({ owner, request, bound });
      return "binding_changed";
    },
    generateTitle: async () => { dispatched.push("title"); return null; },
    dispatchChat: async function* () { dispatched.push("chat"); },
  }));
  try {
    config.standalone = true;
    for (const contextId of [undefined, input.contextId]) {
      const events = await collect(await service.handle({ ...input, contextId }));
      nodeAssert.deepEqual(checks.pop(), { owner: input.userId, request: input.requestId, bound: binding });
      nodeAssert.ok(events.some(event => event.type === "fatal"));
      nodeAssert.deepEqual(dispatched, [], "a changed runtime must receive neither title nor chat");
    }
  } finally {
    config.standalone = standalone;
  }
}

{
  const originalUploadDir = config.uploadDir;
  const originalAttachments = config.enableChatAttachments;
  const uploadDir = await mkdtemp(join(tmpdir(), "beanpilot-model-images-"));
  const file = join(uploadDir, "generated.PNG");
  const csv = join(uploadDir, "generated.csv");
  const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const dispatched: string[] = [];
  config.uploadDir = uploadDir;
  try {
    const service = new ChatRequestApplicationService(dependencies({
      chooseModel: async (_user, _id, _existing, raw) => raw === "personal" ? personal : undefined,
      dispatchChat: async function* (request) {
        dispatched.push(request.uploaded_files![0].filename);
        yield { type: "history_snapshot", messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "Done" }] };
      },
    }));
    Object.assign(config, { enableChatAttachments: false });
    await writeFile(csv, "synthetic");
    const disabled = await service.handle({ ...input, modelChoice: "personal", filePaths: [csv] });
    assert(disabled.kind === "error" && disabled.statusCode === 400, "disabled attachments must not be sent");
    await nodeAssert.rejects(stat(csv));
    await writeFile(csv, "synthetic");
    const builtinDisabled = await service.handle({ ...input, filePaths: [csv] });
    assert(builtinDisabled.kind === "error" && builtinDisabled.statusCode === 400, "built-in attachments disabled");
    await nodeAssert.rejects(stat(csv));
    Object.assign(config, { enableChatAttachments: true });
    await writeFile(file, image);
    await writeFile(csv, "synthetic");
    const rejected = await service.handle({ ...input, modelChoice: "personal", filePaths: [csv, file] });
    assert(rejected.kind === "error", "personal models reject mixed image and text batches");
    nodeAssert.equal(rejected.statusCode, 415);
    nodeAssert.equal(rejected.body.code, "model_text_attachments_only");
    nodeAssert.deepEqual(dispatched, []);
    await nodeAssert.rejects(stat(file));
    await nodeAssert.rejects(stat(csv));
    await writeFile(file, image);
    await writeFile(csv, "synthetic");
    const conflict = new ChatRequestApplicationService(dependencies({
      chooseModel: async () => personal,
      startAgentRunWithMessage: async () => { throw new ModelError("model_conflict"); },
      dispatchChat: async function* () { throw new Error("Rejected request reached the provider"); },
    }));
    await nodeAssert.rejects(conflict.handle({ ...input, modelChoice: "personal", filePaths: [csv] }), /model_conflict/);
    nodeAssert.equal(await readFile(csv, "utf8"), "synthetic");
    await collect(await service.handle({ ...input, filePaths: [file] }));
    await collect(await service.handle({ ...input, modelChoice: "personal", filePaths: [csv] }));
    await nodeAssert.rejects(stat(csv));
    await nodeAssert.rejects(stat(file));
    nodeAssert.deepEqual(dispatched, ["generated.PNG", "generated.csv"]);
  } finally {
    Object.assign(config, { enableChatAttachments: originalAttachments });
    config.uploadDir = originalUploadDir;
    await rm(uploadDir, { recursive: true, force: true });
  }
}

{
  let dispatched = false;
  const existingRun = run({ status: "succeeded", phase: "completed" });
  const uploadDir = await mkdtemp(join(tmpdir(), "beanpilot-recovered-upload-"));
  const uploadedPath = join(uploadDir, "recovered.csv");
  await writeFile(uploadedPath, "synthetic");
  const originalUploadDir = config.uploadDir;
  config.uploadDir = uploadDir;
  const service = new ChatRequestApplicationService(dependencies({
    getRunByClientRequest: async () => existingRun,
    resolveWorkspaceStorage: async () => nodeAssert.fail("replay must skip storage access"),
    loadContextWindow: async () => nodeAssert.fail("replay must skip context preparation"),
    dispatchChat: async function* () { dispatched = true; },
  }));
  try {
    const events = await collect(await service.handle({ ...input, filePaths: [uploadedPath] }));
    assert(events[0]?.type === "run_status", "idempotent replay event");
    assert(!dispatched, "idempotent replay does not dispatch");
    await nodeAssert.rejects(stat(uploadedPath), "idempotent replay discards its upload");
  } finally {
    config.uploadDir = originalUploadDir;
    await rm(uploadDir, { recursive: true, force: true });
  }
}

{
  const activeRun = run();
  const uploadDir = await mkdtemp(join(tmpdir(), "beanpilot-active-upload-"));
  const uploadedPath = join(uploadDir, "active.csv");
  await writeFile(uploadedPath, "synthetic");
  const originalUploadDir = config.uploadDir;
  config.uploadDir = uploadDir;
  const service = new ChatRequestApplicationService(dependencies({
    getActiveRun: async () => activeRun,
    resolveWorkspaceStorage: async () => nodeAssert.fail("active conflict must skip storage access"),
    loadContextWindow: async () => nodeAssert.fail("active conflict must skip context preparation"),
  }));
  try {
    const events = await collect(await service.handle({
      ...input,
      clientRequestId: "other",
      filePaths: [uploadedPath],
    }));
    assert(events[0]?.type === "run_status", "active conflict event");
    await nodeAssert.rejects(stat(uploadedPath), "active conflict discards its upload");
  } finally {
    config.uploadDir = originalUploadDir;
    await rm(uploadDir, { recursive: true, force: true });
  }
}

{
  let pendingPersisted = false;
  let terminalPhase = "";
  const service = new ChatRequestApplicationService(dependencies({
    dispatchChat: async function* () {
      yield {
        type: "approval_required",
        pending_action: {
          action_type: "commit_transaction",
          schema_version: "v1",
          idempotency_key: "pending-key",
          opaque_payload: { operation: "commit" },
          display_summary: { summary: "Prepared change" },
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        },
      };
      yield { type: "history_snapshot", messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "Review" }] };
    },
    createPendingAction: async () => {
      pendingPersisted = true;
      return { action: pendingAction(), reused: false };
    },
    markRunSucceeded: async (value) => {
      terminalPhase = value.phase ?? "";
      return run({ status: "succeeded", phase: terminalPhase });
    },
  }));
  const events = await collect(await service.handle(input));
  assert(pendingPersisted, "pending action persisted");
  assert(terminalPhase === "preview_completed", "pending run terminal phase");
  assert(events.some((event) => event.type === "approval_required"), "approval event");
}

{
  let savedRequiresUserInput: boolean | undefined;
  let persistedPendingActions: PendingActionSummary[] | undefined;
  let pendingPersisted = false;
  const service = new ChatRequestApplicationService(dependencies({
    dispatchChat: async function* () {
      yield {
        is_task_complete: true,
        require_user_input: true,
        content: "A proposal is ready for review.",
      };
      yield { type: "history_snapshot", messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "Proposal" }] };
    },
    createPendingAction: async () => {
      pendingPersisted = true;
      return { action: pendingAction(), reused: false };
    },
    appendFinalAssistantMessage: async (value) => {
      savedRequiresUserInput = value.requiresUserInput;
      persistedPendingActions = value.pendingActions;
      return message("message-assistant", "assistant", "Proposal");
    },
  }));
  const events = await collect(await service.handle(input));
  assert(!pendingPersisted, "prose-only waiting does not persist a pending action");
  assert((persistedPendingActions ?? []).length === 0, "prose-only response has no action block");
  assert(savedRequiresUserInput === false, "prose-only waiting is not executable state");
  assert(!events.some((event) => event.type === "approval_required"), "no approval event from prose");
}

{
  let pendingPersisted = false;
  const service = new ChatRequestApplicationService(dependencies({
    dispatchChat: async function* () {
      yield { type: "approval_required", require_user_input: true, content: "Malformed" };
      yield { type: "history_snapshot", messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "Malformed" }] };
    },
    createPendingAction: async () => {
      pendingPersisted = true;
      return { action: pendingAction(), reused: false };
    },
  }));
  const events = await collect(await service.handle(input));
  assert(!pendingPersisted, "malformed approval chunk does not persist an action");
  assert(!events.some((event) => event.type === "approval_required"), "malformed approval is not forwarded");
}

for (const [code, safeMessage] of [
  ["REPO_UNREACHABLE", "Repository is unreachable."],
  ["AGENT_USAGE_LIMIT", "Request limit reached. Try a smaller task."],
] as const) {
  let failureCode = "";
  let failureMessage = "";
  let notice = "";
  const service = new ChatRequestApplicationService(dependencies({
    dispatchChat: async function* () {
      yield { type: "fatal", code, message: "unsafe raw failure" };
    },
    appendConversationMessage: async (value) => {
      notice = value.content ?? "";
      return message("notice", "assistant", notice);
    },
    markRunFailed: async (value) => {
      failureCode = value.failureCode;
      failureMessage = value.failureMessage ?? "";
      return run({ status: "failed", phase: "failed", failure_code: value.failureCode });
    },
  }));
  const events = await collect(await service.handle(input));
  const fatal = events.find((event) => event.type === "fatal");
  nodeAssert.equal(fatal?.message, safeMessage);
  nodeAssert.equal(fatal?.code, code);
  nodeAssert.equal(fatal?.request_id, input.requestId);
  nodeAssert.equal(failureCode, code);
  nodeAssert.equal(failureMessage, safeMessage);
  nodeAssert.equal(notice, `Error: ${safeMessage} Reference ${input.requestId}.`);
  assert(!JSON.stringify(events).includes("unsafe raw failure"), "fatal redacted");
}

{
  const service = new ChatRequestApplicationService(dependencies({
    dispatchChat: async function* () {
      await new Promise((resolve) => setTimeout(resolve, 0));
      yield { type: "history_snapshot", messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "Done" }] };
    },
  }));
  const events = await collect(await service.handle({ ...input, contextId: undefined }));
  const createdIndex = events.findIndex((event) => event.type === "conversation_created");
  const titleIndex = events.findIndex((event) => event.type === "conversation_title_updated");
  const terminalIndex = events.findIndex((event) => event.type === "run_status");
  assert(createdIndex >= 0 && titleIndex > createdIndex, "title follows creation");
  assert(terminalIndex > titleIndex, "title precedes terminal run event when ready first");
}

{
  const uploadDir = await mkdtemp(join(tmpdir(), "beanpilot-chat-request-"));
  const originalUploadDir = config.uploadDir;
  const beforeEnabled = config.enableChatAttachments;
  Object.assign(config, { enableChatAttachments: true });
  const uploadedPath = join(uploadDir, "generated.txt");
  await writeFile(uploadedPath, "date,amount\n2026-09-01,10.00\n");
  config.uploadDir = uploadDir;
  let dispatchedRequest: Parameters<ChatRequestApplicationDependencies["dispatchChat"]>[0] | null = null;
  let persistedMessage: unknown;
  const service = new ChatRequestApplicationService(dependencies({
    startAgentRunWithMessage: async (request) => {
      persistedMessage = request.message;
      const content = String(request.message.content ?? "");
      return {
        run: run(),
        message: message("message-user", "user", content),
        reused: false,
        activeConflict: null,
      };
    },
    dispatchChat: async function* (request) {
      dispatchedRequest = request;
      yield { type: "history_snapshot", messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "Done" }] };
    },
  }));

  try {
    await collect(await service.handle({ ...input, asOf: "2027-01-01", filePaths: [uploadedPath] }));
    nodeAssert.ok(dispatchedRequest, "chat request was dispatched");
    nodeAssert.equal(dispatchedRequest.as_of, "2027-01-01");
    nodeAssert.equal(dispatchedRequest.query, input.message, "container path is not appended to user text");
    nodeAssert.equal(dispatchedRequest.uploaded_files?.length, 1, "attachment crosses the service boundary");
    nodeAssert.equal(
      Buffer.from(dispatchedRequest.uploaded_files![0].content_base64, "base64").toString("utf8"),
      "date,amount\n2026-09-01,10.00\n",
    );
    nodeAssert.ok(!JSON.stringify(persistedMessage).includes(uploadedPath), "user message has no server path");
    await nodeAssert.rejects(stat(uploadedPath), "SaaS-side upload is removed after handoff");
  } finally {
    Object.assign(config, { enableChatAttachments: beforeEnabled });
    config.uploadDir = originalUploadDir;
    await rm(uploadDir, { recursive: true, force: true });
  }
}

function snapshot(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (key, item) => {
    if (typeof item !== "string") return item;
    if (/^\d{4}-\d{2}-\d{2}T/.test(item)) return "<timestamp>";
    if (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(item)) return "<uuid>";
    if (key === "id" && /^[a-f0-9]{32}$/i.test(item)) return "<block-id>";
    return item;
  }));
}

function approvalChunk(index: number): AgentChunk {
  return {
    type: "approval_required",
    pending_action: {
      action_type: "commit_transaction", schema_version: "v1", idempotency_key: `pending-${index}`,
      opaque_payload: { operation: "commit" }, display_summary: { summary: "Prepared change" },
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    },
  };
}

const historyChunk: AgentChunk = {
  type: "history_snapshot", messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "Done" }],
  usage: { tokens: 7, duration_ms: 0 },
};

interface StreamScenario {
  name: string;
  chunks: AgentChunk[];
  throws?: boolean;
  usageFails?: boolean;
  terminalReadFails?: boolean;
  mustFail?: boolean;
  prior?: { role: "user" | "assistant"; content: string }[];
  title?: "failed" | "pending";
  cancelOn?: "starting" | "approval_required" | "waiting_for_review" | "fatal";
}

const prior: NonNullable<StreamScenario["prior"]> = [{ role: "user", content: input.message }, { role: "assistant", content: "Previous" }];
const scenarios: StreamScenario[] = [
  { name: "empty", chunks: [], mustFail: true },
  { name: "truncated-content", chunks: [{ content: "partial" }], mustFail: true },
  { name: "truncated-after-snapshot", chunks: [historyChunk], throws: true, mustFail: true },
  { name: "malformed-history", chunks: [{ type: "history_snapshot", messages: [null as never] }], mustFail: true },
  { name: "missing-history", chunks: [{ type: "history_snapshot" }], mustFail: true },
  { name: "wrong-run", chunks: [{ ...historyChunk, run_id: "other-run" }], mustFail: true },
  { name: "prior-only", prior, chunks: [{ ...historyChunk, messages: prior }], mustFail: true },
  { name: "missing-answer", prior, chunks: [{ ...historyChunk, messages: [...prior, prior[0]] }], mustFail: true },
  { name: "late-fatal", chunks: [historyChunk, { type: "fatal", code: "INTERNAL_ERROR" }], mustFail: true },
  { name: "truncated-approval", chunks: [approvalChunk(1)], mustFail: true },
  { name: "legacy-tool-turn", prior, chunks: [{ ...historyChunk, messages: [
    ...prior, prior[0], { role: "assistant", content: "" }, { role: "user", content: "tool output" },
    { role: "assistant", content: "Latest" },
  ] }] },
  { name: "empty-answer", chunks: [{ ...historyChunk, messages: [prior[0], { role: "assistant", content: "" }] }], mustFail: true },
  { name: "empty-approval-answer", prior, chunks: [approvalChunk(1), { ...historyChunk, messages: [
    ...prior, prior[0], { role: "assistant", content: "" },
  ] }] },
  { name: "terminal-read-failure", chunks: [historyChunk], terminalReadFails: true },
  { name: "normal", chunks: [{ content: "answer" }, historyChunk] },
  { name: "recoverable-error", chunks: [{ type: "error", code: "TOOL_ERROR", content: "private-detail" }, historyChunk] },
  { name: "fatal-stops-reading", chunks: [{ type: "fatal", code: "REPO_UNREACHABLE", content: "private-detail" }, historyChunk] },
  { name: "legacy-error-stops-reading", chunks: [{ content: "Error: private-detail" }, historyChunk] },
  { name: "dispatch-exception", chunks: [{ content: "partial answer" }], throws: true },
  { name: "multiple-approvals", chunks: [approvalChunk(1), approvalChunk(2), historyChunk] },
  { name: "existing-review-state", chunks: [{ type: "processing_state", state: "waiting_for_review" }, approvalChunk(1), historyChunk] },
  { name: "activity-redaction", chunks: [
    { type: "activity", event_id: "event-1", sequence: 1, category: "tool", state: "completed", visibility: "timeline", display_args: { count: 2, token: "private-detail" }, safe_detail_summary: "Assets:Private:Fixture", fallback_text: "https://private.example.test" },
    { type: "activity", event_id: "event-2", sequence: 2, category: "tool", state: "completed", visibility: "internal" },
    { type: "activity", event_id: "invalid" }, historyChunk,
  ] },
  { name: "repeated-history", chunks: [historyChunk, { ...historyChunk, usage: { tokens: 11, duration_ms: 0 }, messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "Latest" }] }] },
  { name: "usage-failure", chunks: [historyChunk], usageFails: true },
  { name: "title-failure", chunks: [historyChunk], title: "failed" },
  { name: "pending-title-does-not-block", chunks: [historyChunk], title: "pending" },
  { name: "cancel-before-dispatch", chunks: [historyChunk], cancelOn: "starting" },
  { name: "cancel-at-approval", chunks: [approvalChunk(1), historyChunk], cancelOn: "approval_required" },
  { name: "cancel-at-review-state", chunks: [approvalChunk(1), historyChunk], cancelOn: "waiting_for_review" },
  { name: "cancel-at-fatal", chunks: [{ type: "fatal", code: "REPO_UNREACHABLE" }, historyChunk], cancelOn: "fatal" },
];

const traces: Record<string, unknown[]> = {};
for (const scenario of scenarios) {
  const trace: unknown[] = [];
  const events: ChatApplicationEvent[] = [];
  const counts = new Map<string, number>();
  const note = (name: string, value: unknown = {}) => {
    counts.set(name, (counts.get(name) ?? 0) + 1);
    trace.push({ effect: name, input: snapshot(value) });
  };
  const delivery: Array<Record<string, unknown>> = [];
  const traceLogger = {
    ...(logger as object),
    info(value: Record<string, unknown>) {
      if (value.event === "chat.delivery") delivery.push(value);
      note("log.info", value);
    },
    warn(value: unknown) { note("log.warn", value) },
    error(value: unknown) { note("log.error", value) },
  } as typeof logger;
  const deps = dependencies({
    loadContextWindow: async () => {
      note("messages.read");
      return { messages: (scenario.prior ?? []).map((row, i) => message(`prior-${i}`, row.role, row.content)) };
    },
    assembleConversationContext: async ({ messages }) => {
      note("context.assemble");
      return {
        messages: messages.map(({ role, content }) => ({ role, content: content ?? "" })),
        manifest: { assembly_mode: "full" },
      };
    },
    dispatchChat: async function* (request) {
      note("dispatch", request);
      for (let index = 0; index < scenario.chunks.length; index += 1) {
        note("agent.read", { index });
        yield scenario.chunks[index];
      }
      if (scenario.throws) throw new Error("private-detail");
    },
    touchConversation: async (contextId) => { note("conversation.touch", { contextId }) },
    createPendingAction: async (value) => {
      note("approval.persist", value);
      return { action: { ...pendingAction(), id: value.idempotencyKey, idempotency_key: value.idempotencyKey }, reused: false };
    },
    recordRunActivity: async (value) => { note("activity.persist", value) },
    appendFinalAssistantMessage: async (value) => {
      note("assistant.final", value);
      return message("message-final", "assistant", "Done");
    },
    appendConversationMessage: async (value) => {
      note("assistant.notice", value);
      return message("message-notice", "assistant", value.content ?? "");
    },
    markRunSucceeded: async (value) => {
      note("run.succeeded", value);
      return run({ status: "succeeded", phase: value.phase ?? "completed" });
    },
    markRunFailed: async (value) => {
      note("run.failed", value);
      return run({ status: "failed", failure_code: value.failureCode, phase: "failed" });
    },
    recordChatUsage: async (value) => {
      note("usage.persist", value);
      if (scenario.usageFails) throw new Error("private-detail");
    },
    generateTitle: async () => {
      if (scenario.title === "failed") throw new Error("private-detail");
      if (scenario.title === "pending") return new Promise(() => {});
      return conversation("conversation-new");
    },
    buildRunEvents: async (value) => {
      note("terminal.events", value);
      if (scenario.terminalReadFails) throw new Error("private-detail");
      return [{
        type: "run_status",
        run: { id: value.run.id, status: value.run.status, phase: value.run.phase },
        pending_actions: value.run.status === "succeeded"
          ? Array.from({ length: counts.get("approval.persist") ?? 0 }, (_, i) =>
            summarizePendingAction({ ...pendingAction(), id: `pending-${i + 1}` })) : [],
        require_user_input: value.run.status === "succeeded" && Boolean(counts.get("approval.persist")),
      }];
    },
  });
  const service = new ChatRequestApplicationService(deps);
  const result = await service.handle({ ...input, logger: traceLogger, contextId: scenario.title ? undefined : input.contextId });
  nodeAssert.equal(result.kind, "stream", scenario.name);
  if (result.kind !== "stream") throw new Error("Expected stream");
  while (true) {
    const next = await result.events.next();
    if (next.done) break;
    const event = snapshot(next.value) as ChatApplicationEvent;
    events.push(event);
    trace.push({ event });
    if (scenario.cancelOn && (event.type === scenario.cancelOn || event.state === scenario.cancelOn)) {
      await result.events.return(undefined);
      break;
    }
  }
  nodeAssert.ok(!JSON.stringify(events).includes("private-detail"), `${scenario.name}: boundary errors are safe`);
  nodeAssert.equal(counts.get("messages.read"), 1, `${scenario.name}: read context once before dispatch`);
  nodeAssert.equal(counts.get("context.assemble"), 1, `${scenario.name}: assemble context even on the first turn`);
  nodeAssert.equal(counts.get("conversation.touch"), 1, `${scenario.name}: touch conversation once`);
  if (scenario.cancelOn === "approval_required" || scenario.cancelOn === "waiting_for_review") {
    nodeAssert.equal(counts.get("approval.persist"), 1);
    nodeAssert.equal(counts.get("assistant.final"), 1);
    nodeAssert.equal(counts.get("run.succeeded"), 1);
    nodeAssert.equal(counts.get("run.failed") ?? 0, 0);
    nodeAssert.equal(counts.get("usage.persist"), 1);
    nodeAssert.ok(!JSON.stringify(trace).includes("SRV_STREAM_INTERRUPTED"), "review is already durable on disconnect");
  } else if (scenario.cancelOn) {
    nodeAssert.equal(counts.get("run.succeeded") ?? 0, 0, `${scenario.name}: cancellation cannot succeed`);
    nodeAssert.equal(counts.get("run.failed") ?? 0, 1, `${scenario.name}: cancellation closes the run`);
    nodeAssert.equal(counts.get("usage.persist"), 1);
    nodeAssert.ok(JSON.stringify(trace).includes("SRV_STREAM_INTERRUPTED"));
    if (scenario.cancelOn === "starting") nodeAssert.equal(counts.get("dispatch") ?? 0, 0);
  } else {
    nodeAssert.equal((counts.get("run.succeeded") ?? 0) + (counts.get("run.failed") ?? 0), 1);
    nodeAssert.equal(counts.get("usage.persist"), 1);
  }
  if (scenario.mustFail) {
    nodeAssert.equal(counts.get("run.failed"), 1, scenario.name);
    nodeAssert.equal(counts.get("assistant.final") ?? 0, 0, scenario.name);
    nodeAssert.ok(events.some((e) => e.type === "fatal" && e.request_id === input.requestId), scenario.name);
  }
  if (scenario.name === "legacy-tool-turn") {
    nodeAssert.ok(!JSON.stringify(trace).includes("tool output"), "persist only the final answer");
  }
  if (scenario.name === "truncated-approval") {
    nodeAssert.equal(counts.get("approval.persist"), 1);
    nodeAssert.ok(events.some((event) => event.type === "run_status" && event.require_user_input === false));
    nodeAssert.ok(!events.some(event => event.type === "approval_required" || event.state === "waiting_for_review"));
  }
  if (scenario.name === "empty-approval-answer" || scenario.name === "legacy-tool-turn" || scenario.terminalReadFails) {
    nodeAssert.equal(counts.get("run.succeeded"), 1, scenario.name);
    nodeAssert.equal(counts.get("assistant.final"), 1, scenario.name);
    nodeAssert.equal(counts.get("assistant.notice") ?? 0, 0, scenario.name);
  }
  if (scenario.name === "multiple-approvals") {
    nodeAssert.equal(events.filter((event) => event.type === "approval_required").length, 1);
    nodeAssert.equal(counts.get("approval.persist"), 2);
    const approvals = events.filter((event) => event.type === "approval_required");
    nodeAssert.deepEqual(approvals.map((event) => (event.pending_actions as unknown[]).length), [2], "publish the full approval group together");
    nodeAssert.ok(JSON.stringify(trace).includes('"phase":"preview_completed"'));
  }
  if (scenario.name === "existing-review-state") {
    nodeAssert.equal(events.filter((event) => event.type === "processing_state" && event.state === "waiting_for_review").length, 1, "only the terminal review is actionable");
  }
  if (scenario.name === "activity-redaction") {
    nodeAssert.equal(counts.get("activity.persist"), 2);
    nodeAssert.equal(events.filter((event) => event.type === "activity").length, 1);
    nodeAssert.ok(!JSON.stringify(trace).includes("Assets:Private:Fixture"));
    nodeAssert.ok(!JSON.stringify(trace).includes("private.example.test"));
    nodeAssert.ok(!JSON.stringify(trace).includes("private-detail"));
  }
  if (scenario.name === "repeated-history") {
    nodeAssert.equal(counts.get("assistant.final"), 1);
    nodeAssert.ok(JSON.stringify(trace).includes('"tokens":11'));
  }
  if (scenario.name.includes("stops-reading")) nodeAssert.equal(counts.get("agent.read"), 1);
  if (scenario.title) nodeAssert.equal(events.filter((event) => event.type === "conversation_title_updated").length, 0);
  if (scenario.name === "recoverable-error" || scenario.usageFails || scenario.title) {
    nodeAssert.equal(counts.get("run.succeeded"), 1);
  }
  nodeAssert.equal(delivery.length, 1, scenario.name);
  const [metrics] = delivery;
  nodeAssert.deepEqual(Object.keys(metrics).sort(), [
    "agent_run_id", "approval_ready_ms", "duration_ms", "event", "first_text_ms", "outcome", "request_id",
  ]);
  nodeAssert.equal(metrics.outcome, counts.has("run.failed") ? "failed" : "succeeded");
  const sawText = ["normal", "truncated-content", "dispatch-exception"].includes(scenario.name);
  for (const [key, expected] of [
    ["approval_ready_ms", counts.has("approval.persist")],
    ["first_text_ms", sawText],
    ["duration_ms", true],
  ] as const) {
    const ms = metrics[key];
    if (expected) nodeAssert.ok(typeof ms === "number" && ms >= 0 && ms <= Number(metrics.duration_ms), scenario.name);
    else nodeAssert.equal(ms, null, scenario.name);
  }
  traces[scenario.name] = trace;
}

// A draft is transient until the transport and snapshot have both succeeded.
// Untrusted or legacy chunks must not emit anything to the approval UI.
{
  const fixture = JSON.parse(await readFile(new URL("./fixtures/guide-drafts.json", import.meta.url), "utf8"));
  async function buffer(events: AgentChunk[], available = true, files: string[] = []) {
    const state = createChatStreamState();
    const prepared = {
      run: { id: "fixture" }, input: { filePaths: files, guide: available ? { context: {} } : undefined }, uploadedFiles: [],
    } as unknown as PreparedChatRequest;
    for (const chunk of events) {
      const stream = processChatChunk(chunk, prepared, state, {} as ChatStreamDependencies);
      if (chunk.type === "processing_state" && chunk.state !== "waiting_for_review") {
        nodeAssert.equal((await stream.next()).done, false);
      }
      const result = await stream.next();
      nodeAssert.deepEqual(result, { value: false, done: true });
    }
    nodeAssert.deepEqual(state.pendingActionSummaries, []);
    return state.guideBlocked ? null : state.guideDraft;
  }
  const draft = fixture.core_event;
  nodeAssert.deepEqual(await buffer([draft]), draft.change);
  for (const state of ["failed", "waiting_for_review"]) {
    nodeAssert.equal(await buffer([draft, { type: "processing_state", state }]), null);
  }
  nodeAssert.equal(await buffer([draft, draft]), null);
  nodeAssert.equal(await buffer([draft], false), null);
  nodeAssert.equal(await buffer([draft], true, ["example.csv"]), null);
  for (const extra of fixture.reject_events) {
    nodeAssert.equal(await buffer([{ type: draft.type, change: draft.change, ...extra }]), null);
  }
  for (const change of [{ ...draft.change, path: "other" }, { ...draft.change, after: "" }, {}]) {
    nodeAssert.equal(await buffer([{ ...draft, change }]), null);
  }
  const approval = { review_id: "367c5967-ccd1-423b-ad31-64b88e4fcda8", decision: "approve" };
  nodeAssert.ok(reviewDecision.safeParse(approval).success);
  nodeAssert.ok(!reviewDecision.safeParse({ ...approval, ...draft.change }).success);
  nodeAssert.ok(!documentEdit.safeParse({
    action: "remove", before: "rule", binding: "b".repeat(64), expected_head_sha: "a".repeat(40),
  }).success);
}

// Transport completeness is independent of whether a valid snapshot arrived.
{
  const originalFetch = globalThis.fetch;
  const snapshotEvent = `data: ${JSON.stringify(historyChunk)}\n\n`;
  const done = "data: [DONE]\n\n";
  async function readWire(body: string) {
    globalThis.fetch = async () => new Response(body);
    const events: AgentChunk[] = [];
    for await (const event of streamSSE("http://localhost/agent/chat", {})) events.push(event);
    return events;
  }
  try {
    nodeAssert.deepEqual(await readWire(snapshotEvent + done), [historyChunk]);
    await nodeAssert.rejects(readWire(snapshotEvent), /without a terminator/);
    await nodeAssert.rejects(readWire("data: {private-detail\n\n" + snapshotEvent + done), /Malformed agent event/);
    await nodeAssert.rejects(readWire("data: null\n\n" + done), /Malformed agent event/);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

await verifyToolDetails();

// Optional synthetic traces allow a one-off baseline comparison without storing
// production payloads or retaining a duplicate implementation in the repository.
if (process.argv[2]) await writeFile(process.argv[2], JSON.stringify(traces, null, 2));
console.log(`[chat-request-service] Application service verification passed, including ${scenarios.length} stream lifecycle scenarios.`);

function assert(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}
