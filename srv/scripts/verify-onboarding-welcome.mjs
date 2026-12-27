import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");

function read(path) {
  return readFileSync(resolve(root, path), "utf8");
}

function assertIncludes(path, needle, label) {
  const content = read(path);
  if (!content.includes(needle)) {
    throw new Error(`${label}: expected ${path} to include ${JSON.stringify(needle)}`);
  }
}

function assertExcludes(path, needle, label) {
  const content = read(path);
  if (content.includes(needle)) {
    throw new Error(`${label}: expected ${path} not to include ${JSON.stringify(needle)}`);
  }
}

assertIncludes(
  "srv/src/services/onboarding-welcome.ts",
  "ensureConversationForWorkspace",
  "idempotent onboarding welcome conversation",
);
assertIncludes(
  "srv/src/services/onboarding-welcome.ts",
  "dispatchChat",
  "onboarding welcome reuses agent chat dispatch",
);
assertIncludes(
  "srv/src/services/onboarding-welcome.ts",
  "ONBOARDING_WELCOME_PROMPT_SOURCE",
  "hidden onboarding prompt marker",
);
assertExcludes(
  "srv/src/services/onboarding-welcome.ts",
  "listConversationMessages",
  "welcome completion never rereads the full transcript",
);
assertIncludes(
  "frontend/src/hooks/chat-utils.ts",
  "item.source === 'onboarding_welcome_prompt'",
  "hidden onboarding prompt is not rendered",
);
assertIncludes(
  "srv/src/routes/onboarding.ts",
  "welcome_conversation",
  "onboarding APIs expose welcome conversation",
);
assertExcludes(
  "frontend/src/components/onboarding/SetupScreens.tsx",
  "RecordStyleScreen",
  "record-style setup screen removed",
);
assertExcludes(
  "frontend/src/components/onboarding/SetupScreens.tsx",
  "setup.chooseRecordStyle",
  "workspace-ready record-style action removed",
);
assertExcludes(
  "frontend/src/components/Onboarding.tsx",
  "recordStyle",
  "record-style local state removed",
);

console.log("onboarding welcome verification passed");
