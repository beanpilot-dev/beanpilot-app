import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const timelinePaths = [
  "src/components/TimelineEntry.tsx",
  "src/components/timeline/TimelineMessage.tsx",
  "src/components/timeline/PendingActionRenderer.tsx",
  "src/components/timeline/pending-action-presentation.ts",
  "src/components/timeline/ProcessingTrace.tsx",
  "src/components/timeline/processing-presentation.ts",
  "src/components/timeline/ReviewArtifact.tsx",
];
const files = {
  messages: readFileSync(resolve(root, "src/i18n/messages.ts"), "utf8"),
  timeline: timelinePaths.map((path) => readFileSync(resolve(root, path), "utf8")).join("\n"),
  chatInput: readFileSync(resolve(root, "src/components/ChatInput.tsx"), "utf8"),
  infoPane: readFileSync(resolve(root, "src/components/InfoPane.tsx"), "utf8"),
};

const bannedCopy = [
  "Ready for your review",
  "Preview only · no commit yet",
  "Waiting for approval",
  "User confirmation is required before any ledger write is committed.",
  "等待复核",
  "仅供预览 · 尚未提交",
];

for (const [name, content] of Object.entries(files)) {
  for (const banned of bannedCopy) {
    assert(!content.includes(banned), `${name} still contains banned approval copy: ${banned}`);
  }
}

for (const key of [
  "agent.confirmWillCommit",
  "approvalResolution.committed",
  "approvalResolution.discarded",
  "approvalResolution.requestChanged",
  "approvalResolution.expired",
  "approvalResolution.failed",
  "approvalResolution.resolved",
]) {
  assert(countOccurrences(files.messages, `'${key}'`) === 2, `missing localized key pair: ${key}`);
  assert(files.timeline.includes(`t('${key}')`), `TimelineEntry does not render through i18n key: ${key}`);
}

assert(
  files.timeline.includes("if (!displayOnly && !presentation.state.executable)")
    && files.timeline.includes("<PendingActionResolution")
    && files.timeline.includes("pendingActionStatePresentation"),
  "terminal pending actions must render through PendingActionResolution",
);
assert(
  files.timeline.includes("'workflow.awaiting_approval': t('processing.previewReady')"),
  "workflow.awaiting_approval must map to preview-ready i18n copy",
);
assert(
  files.chatInput.includes("t('commit.status')") && files.infoPane.includes("t('commit.status')"),
  "approval composer and info pane must use i18n commit.status",
);

console.log("[approval-copy] Frontend approval copy verification passed.");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function countOccurrences(value, needle) {
  return value.split(needle).length - 1;
}
