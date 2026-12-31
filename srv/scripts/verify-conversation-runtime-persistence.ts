import dotenv from "dotenv";
import Fastify from "fastify";
import { and, eq } from "drizzle-orm";
import { auth } from "../src/lib/auth.js";
import { config } from "../src/config.js";
import { approvalInput } from "./approval-fixture.js";
import { currentHostedLedger } from "../src/db/hosted-ledger.js";
import { seedHostedLedger } from "./hosted-ledger-fixture.js";
import { createConversation } from "../src/db/conversations.js";
import { getDb } from "../src/db/drizzle.js";
import { closePool, getPool } from "../src/db/pool.js";
import {
  type AgentHistoryMessage,
  appendConversationMessage,
  firstBlockId,
  listConversationMessages,
  ONBOARDING_WELCOME_PROMPT_SOURCE,
  pendingActionSummaryBlock,
  readReviewMessages,
  hasResolutionReceipt,
  structuredMessagesToHistory,
  textBlock,
  uiActionBlock,
} from "../src/db/conversation-messages.js";
import {
  claimPendingAction,
  createPendingAction,
  createWorkflow,
  discardPendingAction,
  failClaimedPendingAction,
  listActivePendingActions,
  resolvePendingActionApplied,
  summarizePendingAction,
  resolveReviewedBatch,
  getPendingAction,
} from "../src/db/workflows.js";
import {
  listRecentRuns,
  listRunActivitiesForRuns,
  markRunFailed,
  markRunSucceeded,
  recordRunActivity,
  startAgentRunWithMessage,
} from "../src/db/agent-runs.js";
import { assembleConversationContext, loadContextWindow } from "../src/services/conversation-context.js";
import {
  appendPendingActionBatchUserReceipts,
  appendPendingActionResolutionMessage,
  appendPendingActionUserReceipt,
  buildPendingActionResolutionHistory,
  terminalReceiptText,
} from "../src/services/pending-action-history.js";
import {
  conversations,
  conversationMessages,
  agentRunActivities,
  conversationContext,
  users,
  workspaces,
  workspaceMembers,
} from "../src/db/schema.js";
import { isLegacyAgentErrorChunk, normalizeActivityChunk } from "../src/routes/chat.js";
import { buildRunEvents } from "../src/routes/chat-run.js";
import conversationRoutes from "../src/routes/conversations.js";
import pendingActionRoutes from "../src/routes/pending-actions.js";

dotenv.config();

const suffix = `${process.pid}_${Date.now()}`;
const userId = `verify_user_${suffix}`;
const workspaceId = `verify_workspace_${suffix}`;
const memberId = `verify_member_${suffix}`;
let conversationId = "";

const app = Fastify({ logger: false });
const originalGetSession = auth.api.getSession;

try {
  await seedConversation();
  Object.assign(auth.api, { getSession: async () => ({ user: { id: userId }, session: { userId } }) });
  await app.register(conversationRoutes);
  await app.register(pendingActionRoutes);
  const empty = await fetchHistory();
  assertEqual(empty.messages.length, 0, "empty legacy client projection");
  assertEqual(empty.structured_messages.length, 0, "empty timeline");
  assertEqual(empty.updated_at, null, "empty history has no timestamp");
  assertEqual(empty.last_client_request_id, null, "empty history has no request id");

  await getPool().query("UPDATE workspaces SET management_enabled=TRUE WHERE id=$1", [workspaceId]);
  const ledger = await currentHostedLedger({ userId, workspaceId });
  if (!ledger?.ledger.management_id) throw new Error("Missing test management binding");
  const target = {
    owner: userId, branch: ledger.branch, managementId: ledger.ledger.management_id,
    hosted: { url: "https://github.com/" + ledger.repository + ".git", ledger: ledger.ledger },
  };
  const workflow = await createWorkflow({ conversationId, workspaceId, protocolMode: "pending_action" });
  const run = await startAgentRunWithMessage({
    conversationId, workflowId: workflow.id,
    message: {
      role: "user",
      blocks: [textBlock("Record lunch")],
      content: "Record lunch",
      source: "user",
    },
    clientRequestId: "client_req_success",
    requestId: "srv_req_success",
    model: "verify-model",
    agentVersion: "verify-agent",
    promptVersion: "verify-prompt",
    contextManifest: {
      summary_revision: 0,
      included_message_range: null,
      included_message_count: 0,
      ledger_head: null,
    },
  });
  assertEqual(run.reused, false, "first run is new");
  assertEqual(run.message?.sequence, 1, "trigger message sequence");

  const pendingAction = await createPendingAction({
    workflowId: workflow.id, conversationId, workspaceId, creatingRunId: run.run.id,
    ...await approvalInput(target),
  });
  const pendingSummary = summarizePendingAction(pendingAction.action);
  const assistantPreview = await appendConversationMessage({
    conversationId,
    role: "assistant",
    blocks: [pendingActionSummaryBlock(pendingSummary, "Prepared verification action")],
    content: "Prepared verification action",
    source: "agent",
  });
  assertEqual(assistantPreview.sequence, 2, "assistant preview sequence");
  const activePendingActions = await listActivePendingActions(conversationId);
  assertEqual(activePendingActions[0]?.id, pendingSummary.id, "active pending action listed");
  assertEqual(assistantPreview.blocks[0].type, "pending_action_summary", "pending action block persisted");
  const liveHistory = await fetchHistory();
  assertEqual(liveHistory.last_client_request_id, run.run.client_request_id, "reconnect matches active run");
  assertEqual(liveHistory.agent_runs[0].status, "running", "reconnect keeps polling active run");
  assertEqual(liveHistory.requires_user_input, false, "preparing preview is not actionable");
  assertEqual(liveHistory.active_pending_action, null, "wait for the full assistant reply");
  assertEqual(liveHistory.updated_at, assistantPreview.updated_at, "timestamp covers latest preview");
  const nonAsciiAction = await createVerificationPendingAction("non_ascii_digest", {
    pending_action_id: "pa_123",
    action_type: "commit_transaction",
    execution_spec: {
      transaction_text: '2026-07-03 * "缴纳话费" "pab支付"',
      commit_message: "记录话费",
    },
    digest: "embedded_digest",
    signature: "sha256:embedded_digest",
  });
  assertEqual(
    nonAsciiAction.payload_digest,
    "ab6d250387ee187bff1f5da72a506705de98658fe2c0d768e6cc1508b0c4b2e3",
    "srv persisted non-ASCII pending action digest matches agent-core canonical digest",
  );
  await discardPendingAction({
    actionId: nonAsciiAction.id,
    workspaceId,
    userId,
    resolutionIdempotencyKey: "verify_discard_non_ascii_action",
  });

  await markRunSucceeded({
    runId: run.run.id,
    finalAssistantMessageId: assistantPreview.id,
    phase: "preview_completed",
  });
  const ready = await fetchHistory();
  assertEqual(ready.requires_user_input, true, "active approval requires user input");
  assertEqual(ready.active_pending_action.id, pendingSummary.id, "active approval recovered");
  await recordRunActivity({
    runId: run.run.id,
    eventId: "agent_run_started",
    sequence: 1,
    category: "run",
    state: "started",
    phase: "dispatch",
    actor: "orchestrator",
    visibility: "timeline",
    displayKey: "agent.run.started",
    displayArgs: { safe_count: 1 },
    safeDetailSummary: "Agent run started",
  });
  await recordRunActivity({
    runId: run.run.id,
    eventId: "agent_run_completed",
    sequence: 2,
    category: "run",
    state: "completed",
    phase: "completed",
    actor: "orchestrator",
    visibility: "timeline",
    displayKey: "agent.run.completed",
    displayArgs: { safe_count: 1 },
    safeDetailSummary: "Agent run completed",
  });
  await recordRunActivity({
    runId: run.run.id,
    eventId: "agent_run_started",
    sequence: 2,
    category: "run",
    state: "started",
    phase: "dispatch",
    actor: "orchestrator",
    visibility: "timeline",
    displayKey: "agent.run.started",
    displayArgs: { safe_count: 2 },
    safeDetailSummary: "Agent run started again",
  });

  const duplicate = await startAgentRunWithMessage({
    conversationId,
    message: {
      role: "user",
      blocks: [textBlock("Record lunch")],
      content: "Record lunch",
      source: "user",
    },
    clientRequestId: "client_req_success",
    requestId: "srv_req_duplicate",
    contextManifest: { summary_revision: 0 },
  });
  assertEqual(duplicate.reused, true, "duplicate client request reused existing run");
  assertEqual(duplicate.message, null, "duplicate request did not append a message");
  assertEqual(duplicate.run.id, run.run.id, "duplicate run id");

  const actionRun = await startAgentRunWithMessage({
    conversationId,
    message: {
      role: "user",
      blocks: [
        uiActionBlock({
          action: "confirm",
          text: "UI approval confirmed the prepared ledger write.",
          targetMessageId: assistantPreview.id,
          targetBlockId: firstBlockId(assistantPreview),
        }),
      ],
      content: "UI approval confirmed the prepared ledger write.",
      source: "ui_action",
    },
    clientRequestId: "client_req_active",
    requestId: "srv_req_active",
    contextManifest: { summary_revision: 0 },
  });
  assertEqual(actionRun.reused, false, "active action run is new");
  assertEqual(actionRun.message?.sequence, 3, "action message sequence");

  const collision = await startAgentRunWithMessage({
    conversationId,
    message: {
      role: "user",
      blocks: [textBlock("Another request")],
      content: "Another request",
      source: "user",
    },
    clientRequestId: "client_req_collision",
    requestId: "srv_req_collision",
    contextManifest: { summary_revision: 0 },
  });
  assertEqual(Boolean(collision.activeConflict), true, "second active run collides");
  assertEqual(collision.message, null, "active collision did not append a message");
  assertEqual(collision.run.id, actionRun.run.id, "active collision returns active run");

  await markRunFailed({
    runId: actionRun.run.id,
    failureCode: "SRV_DISPATCH_FAILED",
    failureMessage: "Request failed",
    failureMetadata: { request_id: "srv_req_active" },
  });

  const failedHistory = await fetchHistory();
  assertEqual(failedHistory.last_client_request_id, "client_req_active", "failed request identity retained");
  assertEqual(failedHistory.agent_runs[0].status, "failed", "failed run recovered");
  assertEqual(failedHistory.agent_runs[1].activities.length, 2, "older run activities preserved");

  const concurrentDuplicateResults = await Promise.all([
    startAgentRunWithMessage({
      conversationId,
      message: {
        role: "user",
        blocks: [textBlock("Concurrent retry")],
        content: "Concurrent retry",
        source: "user",
      },
      clientRequestId: "client_req_concurrent",
      requestId: "srv_req_concurrent_a",
      contextManifest: { summary_revision: 0 },
    }),
    startAgentRunWithMessage({
      conversationId,
      message: {
        role: "user",
        blocks: [textBlock("Concurrent retry")],
        content: "Concurrent retry",
        source: "user",
      },
      clientRequestId: "client_req_concurrent",
      requestId: "srv_req_concurrent_b",
      contextManifest: { summary_revision: 0 },
    }),
  ]);
  const concurrentNewRuns = concurrentDuplicateResults.filter((result) => !result.reused);
  const concurrentReusedRuns = concurrentDuplicateResults.filter((result) => result.reused);
  assertEqual(concurrentNewRuns.length, 1, "concurrent duplicate new run count");
  assertEqual(concurrentReusedRuns.length, 1, "concurrent duplicate reused run count");
  assertEqual(concurrentNewRuns[0].run.id, concurrentReusedRuns[0].run.id, "concurrent duplicate run id");
  assertEqual(Boolean(concurrentNewRuns[0].message), true, "concurrent duplicate appended one message");
  assertEqual(concurrentReusedRuns[0].message, null, "concurrent duplicate retry did not append a message");
  await markRunSucceeded({
    runId: concurrentNewRuns[0].run.id,
    phase: "completed",
  });

  const messages = await listConversationMessages(conversationId);
  assertEqual(messages.length, 4, "message count after duplicate and collision");
  assertEqual(messages[2].blocks[0].type, "ui_action", "action block persisted");
  assertEqual(structuredMessagesToHistory(messages).length, 4, "compatibility projection length");

  const runs = await listRecentRuns(conversationId);
  assertEqual(runs.length, 3, "run count");
  const publicActivities = await listRunActivitiesForRuns([run.run.id]);
  assertEqual(publicActivities.length, 2, "listed activity count");
  assertEqual(publicActivities[0].event_id, "agent_run_started", "listed activity ordering");
  const activityRows = await getDb()
    .select()
    .from(agentRunActivities)
    .where(eq(agentRunActivities.runId, run.run.id));
  assertEqual(activityRows.length, 2, "activity event upsert count");
  const startedActivity = activityRows.find((item) => item.eventId === "agent_run_started");
  assertEqual(startedActivity?.sequence, 1, "activity duplicate preserves original sequence");
  assertEqual(startedActivity?.visibility, "timeline", "activity timeline visibility");
  assertEqual(startedActivity?.displayArgs.safe_count, 2, "activity duplicate update");
  const failedRun = runs.find((item) => item.failure_code === "SRV_DISPATCH_FAILED");
  assertEqual(failedRun?.failure_message, "Request failed", "safe failure message");
  assertEqual(failedRun?.failure_metadata.request_id, "srv_req_active", "safe failure metadata");
  assertEqual(
    isLegacyAgentErrorChunk({
      is_task_complete: true,
      require_user_input: false,
      content: "Error: raw backend failure with sensitive details",
    }),
    true,
    "legacy untyped agent error chunk detection",
  );
  const unsafeActivity = normalizeActivityChunk({
    type: "activity",
    event_id: "unsafe_activity",
    run_id: run.run.id,
    sequence: 1,
    category: "run",
    state: "started",
    visibility: "timeline",
    display_args: {
      balance: "1234.56",
      usage: { total: "1000" },
      relative_path: "ledger/main.beancount",
      task_count: 2,
      label: "safe label",
    },
    fallback_text: "./books/main.beancount",
    safe_detail_summary: "src/agent_core/foo.py",
  }, run.run.id);
  assertEqual(Boolean(unsafeActivity), true, "unsafe activity normalized");
  assertEqual(unsafeActivity?.record.displayArgs?.balance, undefined, "balance string redacted");
  assertEqual(unsafeActivity?.record.displayArgs?.usage, undefined, "usage total redacted");
  assertEqual(unsafeActivity?.record.displayArgs?.relative_path, undefined, "relative path arg redacted");
  assertEqual(unsafeActivity?.record.displayArgs?.task_count, 2, "safe numeric arg preserved");
  assertEqual(unsafeActivity?.record.displayArgs?.label, "safe label", "safe string arg preserved");
  assertEqual(unsafeActivity?.record.safeDetailSummary, null, "relative detail redacted");
  assertEqual(unsafeActivity?.forward?.fallback_text, undefined, "relative fallback redacted");

  await getDb().insert(conversationContext).values({
    conversationId,
    pinnedInstructions: "Prefer concise replies.",
    durableBrief: "This conversation is about travel planning.",
    memoryFacts: [{ text: "The user prefers CNY reports." }],
    summaryText: "Earlier visible messages discussed two candidate transactions.",
    summaryCoverageSequence: 2,
    summaryRevision: 3,
  }).onConflictDoNothing();
  const assembled = await assembleConversationContext({
    conversationId,
    messages,
    trigger: "Submit the remaining one",
    model: "verify-model",
    promptVersion: "verify-context-v1",
    ledgerHead: { head_sha: "abc123" },
  });
  assertEqual(assembled.manifest.summary_revision, 3, "context summary revision");
  assertEqual(assembled.manifest.assembly_mode, "full", "context assembly full mode");
  assertEqual(assembled.manifest.included_message_count, messages.length, "context included message count");
  assertEqual(
    assembled.messages.some((message) => message.content.includes("Display-only UI action record: confirm")),
    true,
    "ui action projected as display-only context",
  );
  assertEqual(
    assembled.messages.some((message) => message.content.includes("not executable from chat context")),
    true,
    "pending action projected as non-executable context",
  );
  // Both independent previews may have identical display text. A revision
  // must refer to the selected turn even when a newer preview is in context.
  const proposals = ["private-action-one", "private-action-two"].map(id => ({
    ...pendingSummary, id, display_summary: {},
  }));
  for (const index of [0, 1]) {
    const selected = proposals[index];
    const projection = await assembleConversationContext({
      conversationId, trigger: "Please change the date", model: "verify-model", promptVersion: "verify-context-v1",
      messages: [
        ...proposals.flatMap((proposal, i) => [
          { ...assistantPreview, sequence: 2 * i + 1, role: "user" as const, source: "user",
            blocks: [textBlock(`Request ${i}`)] },
          { ...assistantPreview, sequence: 2 * i + 2, blocks: [pendingActionSummaryBlock(proposal)] },
        ]),
        { ...assistantPreview, sequence: 5, role: "system", source: "ui_action",
          blocks: [uiActionBlock({ action: "request_changes", text: "Changes requested", pendingActionId: selected.id })] },
        { ...assistantPreview, sequence: 6, source: "pending_action_resolution",
          blocks: [pendingActionSummaryBlock({ ...selected, state: "superseded" }, "Superseded")] },
      ],
    });
    const projected = projection.messages.slice(-6);
    const refs = projected.map(m => m.content.match(/\[review [0-9a-f]{16}\]/)?.[0]);
    assertEqual(Boolean(refs[1] && refs[3] && refs[1] !== refs[3]), true, "independent preview references");
    assertEqual(refs[4], refs[index * 2 + 1], "the decision points to the exact preview");
    assertEqual(refs[5], refs[4], "the outcome points to the same preview");
    assertEqual(projection.messages.filter(m => m.role === "user").length, 2, "original requests are not repeated");
    assertEqual(JSON.stringify(projection.messages).includes("private-action-"), false, "action ids are not model input");
  }
  assertEqual(
    assembled.messages.some((message) => message.content.includes("agent_run_started")),
    false,
    "run activities excluded from context",
  );
  const discardedAction = await discardPendingAction({
    actionId: pendingAction.action.id,
    workspaceId,
    userId,
    resolutionIdempotencyKey: "verify_discard_pending_action",
  });
  assertEqual(discardedAction.action?.state, "discarded", "pending action discarded");
  const concurrentClaimAction = await createVerificationPendingAction("concurrent_claim");
  const concurrentClaims = await Promise.all([
    claimPendingAction({
      actionId: concurrentClaimAction.id,
      workspaceId,
      userId,
      resolutionIdempotencyKey: "verify_concurrent_pending_action",
    }),
    claimPendingAction({
      actionId: concurrentClaimAction.id,
      workspaceId,
      userId,
      resolutionIdempotencyKey: "verify_concurrent_pending_action",
    }),
  ]);
  assertEqual(
    concurrentClaims.filter((claim) => claim.status === "claimed").length,
    1,
    "concurrent confirmations produce exactly one dispatch-authorizing claim",
  );
  assertEqual(
    concurrentClaims.filter((claim) => claim.status === "in_progress" && claim.action?.state === "applying").length,
    1,
    "duplicate confirmation observes the in-progress claim instead of acquiring another",
  );
  const winningClaim = concurrentClaims.find((claim) => claim.status === "claimed");
  if (!winningClaim?.action?.claim_id) throw new Error("winning claim missing");
  const revision = {
    workflowId: concurrentClaimAction.workflow_id, workspaceId, userId,
    resolutionIdempotencyKey: "verify_batch_revision",
  };
  const blockedRevision = await app.inject({
    method: "POST", url: `/workflows/${revision.workflowId}/request-changes-all`,
    headers: { origin: config.frontendUrl, cookie: "mcp_csrf=verify_" + suffix, "x-csrf-token": "verify_" + suffix },
    payload: { idempotency_key: revision.resolutionIdempotencyKey },
  });
  assertEqual(blockedRevision.statusCode, 409, "in-flight review blocks batch revision");
  assertEqual(blockedRevision.json().error.code, "PENDING_ACTION_CONFLICT", "revision conflict code");
  assertEqual((await getPendingAction(concurrentClaimAction.id))?.claim_id, winningClaim.action.claim_id, "claim retained");
  const revisable = await createVerificationPendingAction("batch_revision");
  const second = await createVerificationPendingAction("batch_revision_second", undefined, undefined, revisable.workflow_id);
  const changed = await resolveReviewedBatch({ ...revision, workflowId: revisable.workflow_id, state: "superseded",
    members: [revisable, second].map(({ id, payload_digest }) => ({ id, payload_digest })) });
  assertEqual(changed?.[0]?.state, "superseded", "unclaimed batch can be revised");
  await failClaimedPendingAction({
    actionId: concurrentClaimAction.id,
    claimId: winningClaim.action.claim_id,
    workspaceId,
    resolutionIdempotencyKey: "verify_concurrent_pending_action",
    failureCode: "VERIFY_CLEANUP",
  });
  const appliedAction = await createVerificationPendingAction("applied_terminal");
  const appliedClaim = await claimPendingAction({
    actionId: appliedAction.id,
    workspaceId,
    userId,
    resolutionIdempotencyKey: "verify_apply_pending_action",
  });
  assertEqual(appliedClaim.status, "claimed", "pending action claimed for applied state");
  if (!appliedClaim.action?.claim_id) throw new Error("applied pending action claim missing");
  const appliedResult = await resolvePendingActionApplied({
    claimId: appliedClaim.action.claim_id,
    actionId: appliedAction.id,
    workspaceId,
    resolutionIdempotencyKey: "verify_apply_pending_action",
    receipt: { status: "published", commit_sha: "abcdef1234567890abcdef1234567890abcdef12" },
  });
  assertEqual(appliedResult?.state, "applied", "pending action applied");
  if (!appliedResult) throw new Error("applied pending action missing");
  await appendPendingActionUserReceipt({
    action: appliedClaim.action,
    actionKind: "confirm",
    text: "Confirmed ledger write",
  });
  await appendPendingActionResolutionMessage({
    action: appliedResult,
    text: terminalReceiptText(appliedResult),
  });
  await appendPendingActionUserReceipt({
    action: appliedClaim.action,
    actionKind: "confirm",
    text: "Confirmed ledger write",
  });
  await appendPendingActionResolutionMessage({
    action: appliedResult,
    text: terminalReceiptText(appliedResult),
  });
  const appliedHistory = await buildPendingActionResolutionHistory(conversationId, "verify_resolution_history");
  assertEqual(Number.isFinite(Date.parse(appliedHistory.now)), true, "decision includes server time");
  assertEqual(appliedHistory.requires_user_input, false, "applied resolution history does not require input");
  const lastTwoAppliedMessages = appliedHistory.structured_messages.slice(-2);
  assertEqual(lastTwoAppliedMessages[0].blocks[0].type, "ui_action", "confirm receipt message persisted");
  assertEqual(lastTwoAppliedMessages[1].blocks[0].type, "pending_action_summary", "applied receipt message persisted");
  assertEqual(
    appliedHistory.structured_messages.filter((message) =>
      message.source === "pending_action_resolution"
      && message.blocks.some((block) =>
        block.type === "pending_action_summary" && block.pending_action.id === appliedResult.id,
      ),
    ).length,
    1,
    "applied receipt append is idempotent",
  );
  assertEqual(
    lastTwoAppliedMessages[1].content?.includes("abcdef123456"),
    true,
    "applied receipt includes safe commit sha",
  );
  assertEqual(
    terminalReceiptText({ ...appliedResult, result_receipt: { commit_sha: "abcdef1234567890" } }).includes("abcdef"),
    false,
    "an incomplete hash is not presented as a verified commit",
  );
  const restored = await fetchHistory();
  assertEqual(appliedHistory.last_client_request_id, "client_req_concurrent", "approval preserves latest request");
  assertEqual(restored.last_client_request_id, appliedHistory.last_client_request_id, "reload matches approval request");
  assertEqual(appliedHistory.updated_at, lastTwoAppliedMessages[1].updated_at, "timestamp includes resolution receipt");
  assertEqual(restored.updated_at, appliedHistory.updated_at, "reload matches receipt timestamp");
  assertEqual(restored.messages.at(-1).content, lastTwoAppliedMessages[1].content, "legacy clients recover receipt");
  assertEqual(restored.structured_messages.at(-1).id, lastTwoAppliedMessages[1].id, "receipt identity retained");
  const failedFlow = await createWorkflow({ workspaceId, conversationId, protocolMode: "pending_action" });
  const { action: failedAction } = await createPendingAction({
    workspaceId, conversationId, workflowId: failedFlow.id, ...await approvalInput(target),
  });
  const cursor = restored.structured_messages.at(-1).sequence;
  const activePage = await fetchHistory(`?after=${cursor}`);
  assertEqual(Number.isFinite(Date.parse(activePage.now)), true, "paged history includes server time");
  assertEqual(activePage.structured_messages.length, 0, "state only poll");
  assertEqual(activePage.requires_user_input, true, "another tab has a live approval");
  const delivery = { contextId: conversationId, requestId: "verify", run: (await listRecentRuns(conversationId))[0] };
  const initialStatus = (await buildRunEvents(delivery))[0];
  assertEqual(Number.isFinite(Date.parse(String(initialStatus.now))), true, "SSE status includes server time");
  assertEqual(initialStatus.require_user_input, true, "review initially active");
  const failedClaim = await claimPendingAction({
    actionId: failedAction.id,
    workspaceId,
    userId,
    resolutionIdempotencyKey: "verify_fail_pending_action",
  });
  assertEqual(failedClaim.status, "claimed", "pending action claimed for failed state");
  if (!failedClaim.action?.claim_id) throw new Error("failed action claim missing");
  const failedResult = await failClaimedPendingAction({
    claimId: failedClaim.action.claim_id,
    actionId: failedAction.id,
    workspaceId,
    resolutionIdempotencyKey: "verify_fail_pending_action",
    failureCode: "INTEGRITY_FAILED",
  });
  assertEqual(failedResult?.state, "failed", "pending action failed");
  await createVerificationPendingAction("already_expired", undefined, new Date(Date.now() - 60_000));
  const noActivePendingActions = await listActivePendingActions(conversationId);
  assertEqual(noActivePendingActions.length, 0, "resolved pending action not listed active");
  assertEqual(
    (await fetchHistory()).requires_user_input,
    false,
    "stale embedded pending action block does not require input without active action",
  );
  const afterResolution = await buildRunEvents(delivery);
  assertEqual(afterResolution[0].require_user_input, false, "terminal delivery reads resolved state");
  assertEqual(afterResolution[1].active_pending_action, null, "legacy snapshot cannot reactivate a resolved card");
  const closedPage = await fetchHistory(`?after=${cursor}`);
  assertEqual(closedPage.requires_user_input, false, "another tab resolved approval");
  assertEqual(activePage.history_page.revision !== closedPage.history_page.revision, true, "approval revision");
  assertEqual(closedPage.updated_at, restored.updated_at, "idle poll preserves timestamp");
  const summaryFallback = await assembleConversationContext({
    conversationId,
    messages,
    trigger: "Submit the remaining one",
    model: "verify-model",
    promptVersion: "verify-context-v1",
    ledgerHead: null,
    charBudget: 1,
  });
  assertEqual(summaryFallback.manifest.assembly_mode, "summary_recent", "context assembly fallback mode");
  assertEqual(
    Number(summaryFallback.manifest.omitted_message_count) > 0,
    true,
    "context fallback omits older messages",
  );

  const noClientId = await startAgentRunWithMessage({
    conversationId,
    message: { role: "user", blocks: [textBlock("Record lunch")], content: "Record lunch", source: "user" },
    contextManifest: {},
  });
  await markRunFailed({ runId: noClientId.run.id, failureCode: "TEST_FAILURE", failureMessage: "Request failed" });
  await appendConversationMessage({
    conversationId, role: "user", source: ONBOARDING_WELCOME_PROMPT_SOURCE,
    blocks: [textBlock("hidden setup")], content: "hidden setup",
  });
  const repeated = await fetchHistory();
  assertEqual(repeated.last_client_request_id, null, "missing request ID does not acknowledge an older run");
  assertEqual(repeated.messages.filter((m: AgentHistoryMessage) => m.content === "Record lunch").length, 2, "repeated prompts preserved");
  assertEqual(repeated.messages.some((m: AgentHistoryMessage) => m.content === "hidden setup"), false, "setup excluded from old client projection");
  const afterRetry = await buildPendingActionResolutionHistory(conversationId, "verify_no_client_id");
  assertEqual(afterRetry.last_client_request_id, null, "approval never uses an unrelated request ID");
  assertEqual(afterRetry.active_pending_action, null, "expired actions excluded from approvals");
  assertEqual(afterRetry.messages.length, repeated.messages.length, "approval and history projections agree");

  const args = { contextId: conversationId, requestId: "verify", run: (await listRecentRuns(conversationId))[0] };
  const legacy = await buildRunEvents(args);
  const incremental = await buildRunEvents({ ...args, incrementalHistory: true });
  assertEqual(legacy[1]?.type, "history_snapshot", "legacy replay includes snapshot");
  assertEqual(incremental.length, 1, "incremental replay avoids snapshot");
  const { now: legacyTime, ...legacyStatus } = legacy[0];
  const { now: incrementalTime, ...incrementalStatus } = incremental[0];
  assertEqual(Number.isFinite(Date.parse(String(legacyTime))) && Number.isFinite(Date.parse(String(incrementalTime))),
    true, "both history modes include the time of this response");
  assertEqual(JSON.stringify(legacyStatus) === JSON.stringify(incrementalStatus), true, "status parity");
  await verifyHistoryPages(repeated.structured_messages.length);
  await verifyReviewLookup(appliedResult);
  console.log("[conversation-runtime] Runtime persistence verification passed.");
} finally {
  Object.assign(auth.api, { getSession: originalGetSession });
  await app.close();
  await cleanupConversation().catch(() => undefined);
  await closePool().catch(() => undefined);
}

async function fetchHistory(query = "") {
  const response = await app.inject({ method: "GET", url: `/conversations/${conversationId}/history${query}` });
  assertEqual(response.statusCode, 200, "GET conversation history");
  return response.json();
}

async function verifyHistoryPages(start: number) {
  for (const query of ["?after=-1", "?after=2&limit=201", "?after=1.5", "?after=1&after=2"]) {
    const result = await app.inject({ method: "GET", url: `/conversations/${conversationId}/history${query}` });
    assertEqual(result.statusCode, 400, "invalid cursor");
  }
  const first = await fetchHistory("?after=0&limit=2");
  assertEqual(first.history_page.has_more, true, "next page");
  const next = await fetchHistory("?after=2&limit=2");
  assertEqual(next.history_page.anchor_id, first.structured_messages.at(-1).id, "stable anchor");
  assertEqual(next.structured_messages[0].sequence, 3, "exclusive cursor");
  const context = { conversationId, trigger: "test", model: "fixture", promptVersion: "test" };
  for (const total of [start, 160, 1024]) {
    const offset = (await listConversationMessages(conversationId)).length;
    if (total > offset) {
      await getDb().insert(conversationMessages).values(Array.from({ length: total - offset }, (_, i) => ({
        conversationId, id: `${conversationId}_row_${offset + i}`, sequence: offset + i + 1,
        role: i % 11 === 1 ? "tool" : "assistant", content: "x".repeat(512), blocks: [],
      })));
    }
    const full = await measureHistory("");
    const delta = await measureHistory(`?after=${total - 1}`);
    const idle = await measureHistory(`?after=${total}`);
    assertEqual(delta.rows, 1, "one row delta");
    assertEqual(idle.rows, 0, "idle reads no message bodies");
    assertEqual(idle.queries, full.queries + 1, "indexed anchor lookup");
    const window = await loadContextWindow(conversationId);
    const expected = await assembleConversationContext({ ...context, messages: await listConversationMessages(conversationId) });
    const actual = await assembleConversationContext({ ...context, ...window });
    assertEqual(JSON.stringify(expected) === JSON.stringify(actual), true, "context and manifest parity");
    if (total === 1024) {
      assertEqual(window.messages.length, 128, "bounded dense context read");
      assertEqual(delta.bytes * 10 < full.bytes, true, "long transcript delta reduction");
    }
    console.log("[history-sample]", JSON.stringify({ total, full, delta, idle, context_rows: window.messages.length }));
  }
}

async function verifyReviewLookup(example: NonNullable<Awaited<ReturnType<typeof getPendingAction>>>) {
  const first = { ...example, id: "earlier-" + suffix };
  const second = { ...example, id: "later-" + suffix };
  const preview = await appendConversationMessage({
    conversationId, role: "assistant", source: "agent",
    blocks: [
      textBlock("not a preview"),
      { id: "legacy", text: "earlier", type: "batch_preview", pending_action_id: first.id },
      { id: "nested", text: "later", type: "transaction_preview", pending_action: summarizePendingAction(second) },
    ],
  });
  await appendConversationMessage({
    conversationId, role: "system", source: "ui_action",
    blocks: [
      uiActionBlock({ action: "cancel", text: "different kind", pendingActionId: second.id }),
      uiActionBlock({ action: "confirm", text: "old client", targetMessageId: preview.id, targetBlockId: "legacy" }),
    ],
  });
  await appendConversationMessage({
    conversationId, role: "assistant", source: "agent", blocks: [pendingActionSummaryBlock(summarizePendingAction(first))],
  });
  const unrelated = await createConversation(userId, "Other verifier conversation");
  if (!unrelated) throw new Error("Missing test ledger binding");
  try {
    await appendPendingActionResolutionMessage({ action: { ...second, conversation_id: unrelated.id }, text: "elsewhere" });
    assertEqual(await hasResolutionReceipt(conversationId, second.id), false, "same action id elsewhere is unrelated");
    const lookup = () => readReviewMessages(conversationId, [first.id, second.id], "confirm");
    assertEqual((await lookup()).length, 3, "skip unrelated history and keep all relevant previews");
    await Promise.all(Array.from({ length: 3 }, async () => {
      await appendPendingActionBatchUserReceipts({
        actions: [first, second], actionKind: "confirm",
        textForAction: (_, index, count) => `approved item ${index + 1} of ${count}`,
      });
      await appendPendingActionResolutionMessage({ action: second, text: "ok" });
    }));
    const rows = await lookup();
    assertEqual(rows.length, 5, "one new ui message and one new outcome");
    const [receipt] = rows[3].blocks;
    if (receipt.type !== "ui_action") throw new Error("expected UI action");
    assertEqual(rows[3].blocks.length, 1, "legacy target-only receipt deduplicated against first preview");
    assertEqual(receipt.text, "approved item 2 of 2", "batch position retained");
    assertEqual(receipt.target_message_id, preview.id, "first message with the preview");
    assertEqual(receipt.target_block_id, "nested", "nested preview in a multi-block message");
    assertEqual(await hasResolutionReceipt(conversationId, second.id), true, "durable outcome visible");
  } finally {
    await getDb().delete(conversations).where(eq(conversations.id, unrelated.id));
  }
}

async function measureHistory(query: string) {
  const pool = getPool();
  const original = pool.query;
  let queries = 0;
  pool.query = new Proxy(original, {
    apply(target, self, args) {
      queries++;
      return Reflect.apply(target, self, args);
    },
  });
  try {
    const response = await fetchHistory(query);
    return { queries, rows: response.structured_messages.length, bytes: Buffer.byteLength(JSON.stringify(response)) };
  } finally {
    pool.query = original;
  }
}

async function seedConversation(): Promise<void> {
  const db = getDb();
  await db.insert(users).values({
    id: userId,
    name: "Verifier",
    email: `${userId}@example.test`,
    emailVerified: true,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    name: "Verifier Workspace",
    integrationStatus: "ready",
  });
  await db.insert(workspaceMembers).values({
    id: memberId,
    workspaceId,
    userId,
    role: "owner",
  });
  await seedHostedLedger(workspaceId);
  const conversation = await createConversation(userId, "Verifier Conversation");
  if (!conversation) throw new Error("Missing test ledger binding");
  conversationId = conversation.id;
}

async function createVerificationPendingAction(
  label: string,
  opaquePayload: Record<string, unknown> = {
    action_type: "verify_action",
    schema_version: "verify-v1",
    execution_spec: { operation: "verify" },
  },
  expiresAt = new Date(Date.now() + 15 * 60 * 1000),
  workflowId?: string,
) {
  const workflow = workflowId ? { id: workflowId } : await createWorkflow({
    conversationId,
    workspaceId,
    protocolMode: "pending_action",
  });
  const created = await createPendingAction({
    workflowId: workflow.id,
    conversationId,
    workspaceId,
    actionType: "verify_action",
    schemaVersion: "verify-v1",
    idempotencyKey: `verify_${label}_${suffix}`,
    opaquePayload,
    displaySummary: {
      summary: "Prepared verification action",
      diff: "+ verification action",
    },
    expiresAt,
  });
  return created.action;
}

async function cleanupConversation(): Promise<void> {
  const db = getDb();
  await db.delete(conversations).where(eq(conversations.id, conversationId));
  await db.delete(workspaceMembers).where(and(
    eq(workspaceMembers.workspaceId, workspaceId),
    eq(workspaceMembers.userId, userId),
  ));
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await db.delete(users).where(eq(users.id, userId));
}

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`);
  }
}
