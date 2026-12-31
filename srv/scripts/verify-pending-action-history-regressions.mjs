import { readFileSync } from "node:fs";

const history = readFileSync(new URL("../src/services/pending-action-history.ts", import.meta.url), "utf8");
const projection = readFileSync(new URL("../src/db/conversation-messages.ts", import.meta.url), "utf8");
const chat = readFileSync(new URL("../src/routes/chat.ts", import.meta.url), "utf8");
const chatRun = readFileSync(new URL("../src/routes/chat-run.ts", import.meta.url), "utf8");
const chatApplication = ["chat-request-stream", "chat-stream-events"]
  .map((name) => readFileSync(new URL(`../src/services/${name}.ts`, import.meta.url), "utf8"))
  .join("\n");
const pendingActions = readFileSync(new URL("../src/routes/pending-actions.ts", import.meta.url), "utf8");
const batch = readFileSync(new URL("../src/services/pending-action-batch.ts", import.meta.url), "utf8");
const application = readFileSync(new URL("../src/services/pending-action-application.ts", import.meta.url), "utf8");
const workflows = readFileSync(new URL("../src/db/workflows.ts", import.meta.url), "utf8");

const checks = [
  {
    name: "pending action services stay independent of HTTP routes",
    ok: [batch, application, history].every((source) => !/(?:from\s*|import\s*\(?\s*)["'][^"']*\/routes\//.test(source)),
  },
  {
    name: "ui_action receipts persist as system messages",
    ok: /source: "ui_action"[\s\S]*?role: "system"|role: "system"[\s\S]*?source: "ui_action"/.test(history),
  },
  {
    name: "ui_action receipts project to agent as system context",
    ok: projection.includes("UI control event:"),
  },
  {
    name: "assistant markdown block precedes pending action summary blocks",
    ok: chatRun.includes("...(content ? [markdownBlock(content)] : [])")
      && chatRun.indexOf("...(content ? [markdownBlock(content)] : [])") < chatRun.indexOf("pendingActionSummaryBlock(", chatRun.indexOf("...(content ? [markdownBlock(content)] : [])")),
  },
  {
    name: "pending action summaries never forward model-authored continuation instructions",
    ok: !workflows.includes("continue_after_approval") && !workflows.includes("next_intent_summary"),
  },
  {
    name: "only a complete publication schedules a server follow-up",
    ok: !pendingActions.includes("continuationFromAction") && !batch.includes("continuationFromAction")
      && !application.includes("continue_after_approval") && application.includes("verifiedPublication: true")
      && workflows.includes("await enqueueApprovalFollowup(tx, action)"),
  },
  {
    name: "chat route has no legacy preview reply guard",
    ok: !chat.includes("LEGACY_PREVIEW_DISPLAY_ONLY")
      && !chat.includes("classifyLegacyChatAction")
      && !chat.includes("LEGACY_UI_COMMANDS")
      && !chat.includes("messageRequiresInput"),
  },
  {
    name: "recovered chat streams require input only for active pending actions",
    ok: chatRun.includes("listActivePendingActions(input.contextId)")
      && chatRun.includes("require_user_input: pendingActions.length > 0"),
  },
  {
    name: "chat terminal review state is derived from persisted pending actions",
    ok: !chatApplication.includes("if (chunk.require_user_input)")
      && chatApplication.includes("const approvals = projectedApprovals(state.pendingActionSummaries, events, terminalRun);")
      && chatApplication.includes("const requiresUserInput = approvals.length > 0;")
      && chatApplication.includes("requiresUserAction: requiresUserInput")
      && chatApplication.includes("requireUserInput: requiresUserInput"),
  },
  {
    name: "batch approval receipts use distinct change set item copy",
    ok: history.includes("appendPendingActionBatchUserReceipts")
      && history.includes("Review approved for change set item")
      && history.includes("Changes requested for change set item"),
  },
  {
    name: "only a newly acquired pending-action claim may dispatch batch apply",
    ok: batch.includes('if (claim.status !== "claimed" || !claim.action)')
      && !batch.includes('claim.action.state === "claimed" && claim.action.resolution_idempotency_key === resolutionIdempotencyKey'),
  },
];

const failed = checks.filter((check) => !check.ok);
if (failed.length > 0) {
  for (const check of failed) {
    console.error(`FAIL ${check.name}`);
  }
  process.exit(1);
}

for (const check of checks) {
  console.log(`OK ${check.name}`);
}
