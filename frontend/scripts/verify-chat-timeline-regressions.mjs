import { readFileSync } from "node:fs";

const timeline = [
  "../src/components/TimelineEntry.tsx",
  "../src/components/timeline/TimelineMessage.tsx",
  "../src/components/timeline/PendingActionRenderer.tsx",
  "../src/components/timeline/pending-action-presentation.ts",
  "../src/components/timeline/ProcessingTrace.tsx",
  "../src/components/timeline/processing-presentation.ts",
  "../src/components/timeline/ReviewArtifact.tsx",
  "../src/components/timeline/MarkdownText.tsx",
].map((path) => readFileSync(new URL(path, import.meta.url), "utf8")).join("\n");
const hook = readFileSync(new URL("../src/hooks/useChat.ts", import.meta.url), "utf8");
const streamUpdates = readFileSync(new URL("../src/hooks/chat-stream-updates.ts", import.meta.url), "utf8");
const chatUtils = readFileSync(new URL("../src/hooks/chat-utils.ts", import.meta.url), "utf8");
const hydration = readFileSync(new URL("../src/hooks/useChatHydration.ts", import.meta.url), "utf8");
const chatInput = readFileSync(new URL("../src/components/ChatInput.tsx", import.meta.url), "utf8");
const client = ["../src/api/pending-actions.ts", "../src/api/contracts/chat.ts"]
  .map((path) => readFileSync(new URL(path, import.meta.url), "utf8")).join("\n");
const sidebar = readFileSync(new URL("../src/components/Sidebar.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/index.css", import.meta.url), "utf8");
const pendingHistory = readFileSync(new URL("../../srv/src/services/pending-action-history.ts", import.meta.url), "utf8");
const pendingRoutes = readFileSync(new URL("../../srv/src/routes/pending-actions.ts", import.meta.url), "utf8");
const conversationRoutes = readFileSync(new URL("../../srv/src/routes/conversations.ts", import.meta.url), "utf8");
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

const checks = [
  {
    name: "message prose renders before multi-action change sets",
    ok: /<MessageText content=\{message\.content\} \/>\s*<ChangeSetCard actions=\{message\.pendingActions\} \/>/s.test(timeline),
  },
  {
    name: "structured multi-action pending summaries render one grouped change-set card",
    ok: timeline.includes("shouldGroupPendingActionBlocks")
      && timeline.includes("shouldSuppressGroupedPendingActionBlock")
      && timeline.includes("renderStructuredBlocks(message, activeActionIds)")
      && timeline.includes("groupedActionIds.has(block.pending_action.id)")
      && timeline.includes("groupedActionIds.has(block.pending_action_id)")
      && timeline.includes("<ChangeSetCard key=\"grouped-pending-actions\" actions={message.pendingActions ?? []} />")
      && timeline.includes("if (renderedChangeSet) return []")
      && !timeline.includes("message.blocks.map((block) => <BlockRenderer"),
  },
  {
    name: "message prose renders before single pending-action artifacts",
    ok: /<MessageText content=\{message\.content\} \/>\s*<PendingActionArtifact action=\{message\.pendingAction\} \/>/s.test(timeline),
  },
  {
    name: "system ui_action blocks render as compact system events",
    ok: timeline.includes("ui-action-event") && chatUtils.includes("isTimelineSystemMessage"),
  },
  {
    name: "ui_action receipts use product-facing copy instead of raw implementation strings",
    ok: pendingHistory.includes("userReceiptText")
      && pendingRoutes.includes("userReceiptText(\"confirm\"")
      && pendingRoutes.includes("userReceiptText(\"request_changes\"")
      && pendingRoutes.includes("userReceiptText(\"cancel\"")
      && !pendingHistory.includes("UI approval confirmed the prepared ledger write")
      && !pendingHistory.includes("UI action requested changes"),
  },
  {
    name: "approval chunks preserve existing assistant content",
    ok: hook.includes("chatStreamUpdate(chunk,")
      && streamUpdates.includes("content: message.content || content"),
  },
  {
    name: "history snapshots reconcile unmatched optimistic request messages",
    ok: hook.includes("mergeWithOptimisticMessages(mapped, messagesRef.current")
      && hydration.includes("mergeWithOptimisticMessages(mapped, messagesRef.current")
      && chatUtils.includes("hasAuthoritativeAgentResult"),
  },
  {
    name: "frontend resolution controls use pending-action endpoints",
    ok: hook.includes("confirmPendingAction(")
      && hook.includes("confirmWorkflowPendingActions(")
      && client.includes("/pending-actions/")
      && client.includes("/workflows/")
      && !chatInput.includes("Commit confirmed")
      && !hook.includes("Commit confirmed"),
  },
  {
    name: "single-action commit labels derive from pending action type",
    ok: chatInput.includes("commitButtonLabel")
      && chatInput.includes("commit.openAccount")
      && hook.includes("pendingProposalActionType"),
  },
  {
    name: "stale processing traces are suppressed after structured final output",
    ok: timeline.includes("shouldRenderProcessingTrace")
      && timeline.includes("hasFinalStructuredOutput"),
  },
  {
    name: "stale embedded active pending actions render display-only without active server authorization",
    ok: timeline.includes("activeActionIds")
      && timeline.includes("displayOnly={!activeActionIds.has(block.pending_action.id) && isExecutablePendingAction(block.pending_action)}")
      && timeline.includes("agent.previewNoLongerExecutable")
      && timeline.includes("previous-preview")
      && timeline.includes("collapseDisplayOnly={false}")
      && timeline.includes("const footerNote = displayOnly ? t('agent.previewNoLongerExecutable') : null")
      && chatUtils.includes("const listedAction = actionById.get(blockAction.id)")
      && !chatUtils.includes("?? blockAction"),
  },
  {
    name: "review artifacts expose only one preview-ready status label",
    ok: !timeline.includes("review-artifact__pill")
      && !timeline.includes("<span className=\"review-artifact__pill\">"),
  },
  {
    name: "sidebar pending review badges use server-authoritative pending counts",
    ok: conversationRoutes.includes("pending_action_count")
      && conversationRoutes.includes("listActivePendingActions")
      && client.includes("pending_action_count?: number")
      && sidebar.includes("sidebar__item__badge")
      && css.includes(".sidebar__item__badge"),
  },
  {
    name: "technical trace detail rows collapse repeated labels",
    ok: timeline.includes("activityDetailGroups")
      && timeline.includes("last.count += 1")
      && timeline.includes("activity.count > 1"),
  },
  {
    name: "chat workspace and timeline can shrink between pinned side panels",
    ok: /\.workspace-shell,\s*\.workspace-shell__body\s*\{[^}]*min-width:\s*0;[^}]*flex:\s*1 1 0%/s.test(css)
      && /\.review-workspace\s*\{[^}]*width:\s*0;[^}]*min-width:\s*0;[^}]*flex:\s*1 1 0%/s.test(css)
      && /\.timeline\s*\{[^}]*min-width:\s*0;[^}]*overflow-y:\s*auto;[^}]*overflow-x:\s*hidden/s.test(css),
  },
  {
    name: "wide markdown tables and code blocks scroll inside their message",
    ok: /\.tl-entry__text \.md-table-scroll\s*\{[^}]*width:\s*100%;[^}]*min-width:\s*0;[^}]*overflow-x:\s*auto/s.test(css)
      && /\.code-block\s*\{[^}]*overflow-x:\s*auto;[^}]*width:\s*100%;[^}]*min-width:\s*0/s.test(css),
  },
  {
    name: "successful confirmation continuation starts a follow-up chat turn",
    ok: hook.includes("response.continuation?.continue_after_approval")
      && hook.includes("sendMessage(nextIntent)"),
  },
  {
    name: "conversation creation keeps the live chat hook mounted",
    ok: !app.includes("key={route.kind === 'conversation'")
      && hydration.includes("preserveMessagesForCreatedId.current === conversationId) return")
      && hydration.includes("useEffect(() => invalidateHydration, [invalidateHydration])")
      && hook.includes("preserveMessagesForCreatedId.current = null")
      && hook.includes("mountedRef.current = false")
      && hook.includes("activeStreamRef.current = null")
      && hook.includes("const ownsActiveStream = () => ownsChatStream(")
      && app.includes("key={chat.instance}")
      && app.includes("instance: (current?.instance ?? 0) + 1")
      && app.includes("current && { ...current, conversation: conv }")
      && app.includes("currentAppPath() === '/playground'"),
  },
  {
    name: "active run recovery is terminal-state driven beyond discovery timeout",
    ok: hydration.includes("if (input.matchingRunActive) return true")
      && hydration.includes("shouldContinueHydrationPolling({")
      && !hydration.includes("Date.now() - startedAt < maxPollMs"),
  },
  {
    name: "active run hydration survives transient failures and newer requests",
    ok: hydration.includes("shouldRetryHydrationAfterError({")
      && hydration.includes("if (matchingRunActive) activeRunObserved = true")
      && hydration.includes("matchingRunFound: Boolean(matchingRun)")
      && hydration.includes("latestRequestMatches"),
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
