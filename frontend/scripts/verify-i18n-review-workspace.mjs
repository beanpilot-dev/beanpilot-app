import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const timelinePaths = [
  "src/components/TimelineEntry.tsx",
  "src/components/timeline/TimelineMessage.tsx",
  "src/components/timeline/PendingActionRenderer.tsx",
  "src/components/timeline/pending-action-presentation.ts",
  "src/components/timeline/ProcessingTrace.tsx",
  "src/components/timeline/processing-presentation.ts",
  "src/components/timeline/ReviewArtifact.tsx",
  "src/components/timeline/MarkdownText.tsx",
];
const files = {
  messages: readFileSync(resolve(root, "src/i18n/messages.ts"), "utf8"),
  timeline: timelinePaths.map((path) => readFileSync(resolve(root, path), "utf8")).join("\n"),
  chatInput: readFileSync(resolve(root, "src/components/ChatInput.tsx"), "utf8"),
  infoPane: readFileSync(resolve(root, "src/components/InfoPane.tsx"), "utf8"),
  setupPrimitives: readFileSync(resolve(root, "src/components/onboarding/SetupPrimitives.tsx"), "utf8"),
  access: readFileSync(resolve(root, "src/components/LedgerAccessCard.tsx"), "utf8"),
  onboarding: readFileSync(resolve(root, "src/components/Onboarding.tsx"), "utf8"),
  setupScreens: readFileSync(resolve(root, "src/components/onboarding/SetupScreens.tsx"), "utf8"),
};

for (const key of [
  "agent.proposalOrdinal",
  "processing.detailRepeatCount",
  "setup.activitySeverityInfo",
  "setup.ledgerName",
  "access.initDetail",
  "access.confirmInit",
]) {
  assert(countOccurrences(files.messages, `    '${key}'`) === 2, `missing localized key pair: ${key}`);
}

for (const key of [
  "agent.proposalOrdinal",
  "processing.detailRepeatCount",
]) {
  assert(files.timeline.includes(`t('${key}'`), `TimelineEntry must render ${key} through i18n`);
}

assert(
  files.setupPrimitives.includes("event.severity ?? t('setup.activitySeverityInfo')"),
  "setup activity fallback severity must render through i18n while preserving provided severities",
);
assert(
  !files.timeline.includes("`Proposal ${index + 1}`"),
  "TimelineEntry must not hard-code proposal fallback labels",
);
assert(
  !files.timeline.includes("` x${activity.count}`"),
  "TimelineEntry must not hard-code repeated trace count suffixes",
);
assert(
  !files.setupPrimitives.includes("event.severity ?? 'info'"),
  "SetupPrimitives must not hard-code fallback severity copy",
);

for (const [name, content] of Object.entries({
  timeline: files.timeline,
  chatInput: files.chatInput,
  infoPane: files.infoPane,
  setupPrimitives: files.setupPrimitives,
  setupScreens: files.setupScreens,
  onboarding: files.onboarding,
  access: files.access,
})) {
  assert(content.includes("t('"), `${name} must render product-owned copy through i18n`);
}

for (const snippet of [
  "candidate.path",
  "ledger.entry_path",
  "plan.include_line",
  "plan.sidecar_main_path",
  "ledger.branch",
  "event.code",
  "conversation.tag",
  "conversation.account_whitelist.map",
  "row.account",
  "row.total",
  "content={diff}",
  "ledgerTitle",
  "preview.initial_files",
]) {
  assert(
    Object.values(files).some((content) => content.includes(snippet)),
    `expected raw user, ledger, or machine value to remain rendered directly: ${snippet}`,
  );
}

assert(
  files.setupScreens.includes("t('setup.ledgerName')") &&
    files.setupScreens.includes("t('access.initDetail')") &&
    files.setupScreens.includes("t('access.confirmInit')"),
  "clean repository setup must localize its title field and one-time approval",
);

assert(
  !files.setupScreens.includes("code={'option \"title\" \"Personal Ledger\""),
  "clean repository setup preview must not hard-code starter ledger metadata",
);

console.log("[i18n-review-workspace] Frontend i18n review workspace verification passed.");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function countOccurrences(value, needle) {
  return value.split(needle).length - 1;
}
