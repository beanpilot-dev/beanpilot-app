import assert from "node:assert/strict";
import { redactForLog, toReasonCode } from "../dist/lib/logging.js";
import { normalizeActivityChunk } from "../dist/routes/chat-sse.js";

const payload = {
  authorization: "Bearer ghs_secret",
  cookie: "sid=secret",
  code: "oauth-code",
  state: "onboarding-state",
  status_code: 500,
  agent: {
    code: "REPO_AUTH_FAILED",
    has_code: true,
  },
  repo: {
    token: "ghs_secret",
    url: "https://github.com/user/private-ledger.git",
  },
  api_key: "sk-secret",
  model_access: { key: "test-key", proof: "test-proof", grant: "test-grant", envelope: "test-envelope" },
  account_whitelist: ["Expenses:Secret"],
  amount: "123.45 USD",
  safe_count: 2,
};

const redacted = redactForLog(payload);

assert.equal(redacted.authorization, "[REDACTED]");
assert.equal(redacted.cookie, "[REDACTED]");
assert.equal(redacted.code, "[REDACTED]");
assert.equal(redacted.state, "[REDACTED]");
assert.equal(redacted.status_code, 500);
assert.deepEqual(redacted.agent, { code: "REPO_AUTH_FAILED", has_code: true });
assert.deepEqual(redacted.repo, {
  token: "[REDACTED]",
  url: "[REDACTED_FINANCIAL_CONTENT]",
});
assert.equal(redacted.api_key, "[REDACTED]");
assert.deepEqual(Object.values(redacted.model_access), Array(4).fill("[REDACTED]"));
assert.equal(redacted.account_whitelist, "[REDACTED_FINANCIAL_CONTENT]");
assert.equal(redacted.amount, "[REDACTED_FINANCIAL_CONTENT]");
assert.equal(redacted.safe_count, 2);
const privateCall = { type: "tool_detail", arguments: { bql: "private input" }, result: { label: "private output" } };
assert.doesNotMatch(JSON.stringify(redactForLog({ event: privateCall, tool_details: [privateCall] })), /private/);
const tool = normalizeActivityChunk({
  type: "activity", event_id: "tool_ledger_query_started_4", sequence: 4, category: "tool", state: "started",
  visibility: "details", display_args: { ...privateCall, extra: "private data", detail_start_sequence: 1 },
  safe_detail_summary: "private data", fallback_text: "private data",
}, "run-1");
assert(tool);
assert.doesNotMatch(JSON.stringify(tool), /private|argument|result|tool_detail|detail_start_sequence/);
assert.equal(toReasonCode("GitHub API returned 401!"), "github_api_returned_401");
assert.equal(toReasonCode("bad token ghs_abcdefghijklmnopqrstuvwxyz123456"), "bad_token_redacted");

const normalizedActivity = normalizeActivityChunk({
  type: "activity",
  event_id: "workflow.prepare.completed",
  run_id: "agent-run-from-core",
  sequence: 1,
  category: "workflow",
  state: "completed",
  phase: "prepare",
  actor: "agent",
  visibility: "timeline",
  display_key: "workflow.awaiting_approval",
  display_args: {
    workflow_id: "wf-123",
    duration_ms: 42,
    detail_start_sequence: "spoofed",
    account_name: "Expenses:Secret",
    amount: "123.45 USD",
    repo_url: "https://github.com/user/private-ledger.git",
    ledger_path: "data/main.beancount",
  },
  fallback_text: "Waiting for approval",
  safe_detail_summary: "Ready for review",
}, "srv-run-123");

assert.ok(normalizedActivity);
assert.deepEqual(normalizedActivity.record.displayArgs, {
  workflow_id: "wf-123",
  duration_ms: 42,
});
assert.equal(normalizedActivity.record.runId, "srv-run-123");
assert.equal(normalizedActivity.record.category, "workflow");
assert.equal(normalizedActivity.forward?.run_id, "srv-run-123");
assert.deepEqual(normalizedActivity.forward?.display_args, {
  workflow_id: "wf-123",
  duration_ms: 42,
});
assert.equal(JSON.stringify(normalizedActivity).includes("Expenses:Secret"), false);
assert.equal(JSON.stringify(normalizedActivity).includes("123.45 USD"), false);
assert.equal(JSON.stringify(normalizedActivity).includes("private-ledger"), false);
assert.equal(JSON.stringify(normalizedActivity).includes("data/main.beancount"), false);

console.log("redaction verification passed");
