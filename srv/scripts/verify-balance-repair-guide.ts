/** Offline repair checks for the private guide preflight and public MCP projection. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { projectLedgerRead } from "../src/services/ledger-tool-contract.js";

// The gateway suite configures hosted mode. Running this file alone also
// checks the standalone binding and its separate proposal-tool discovery.
if (process.env.BEANPILOT_STANDALONE === undefined) {
  Object.assign(process.env, {
    NODE_ENV: "test", BEANPILOT_STANDALONE: "1", BEANPILOT_DEMO: "0",
    FRONTEND_URL: "https://app.example.test", BETTER_AUTH_URL: "https://app.example.test",
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    LEDGER_RUNTIME_SECRET: randomBytes(32).toString("hex"),
  });
}
const { config } = await import("../src/config.js");
const { prepareGuide, readGuideStatus, GuideUnavailable, LedgerPreflightError } = await import("../src/services/ledger-guide.js");
const { inspectStandaloneLedger, standaloneTools } = await import("../src/services/standalone-runtime.js");
const head = "b".repeat(40);
const binding = { source_id: "sha256:" + "1".repeat(64), branch: "main", config_version: "sha256:" + "2".repeat(64) };
const identity = {
  managementId: "a".repeat(32),
  workspaceId: "workspace", repositoryId: binding.source_id, branch: binding.branch, configRevision: binding.config_version,
};
const layout = {
  entry_path: "data/main.beancount", sidecar_main_path: "data/agent_inc/main.beancount",
  sidecar_write_dir: "data/agent_inc",
};
const target = config.standalone ? identity : {
  ...identity, hosted: {
    ledger: { ...layout, management_id: identity.managementId, validated_head_sha: head },
    repo: { url: "https://fixture.invalid", token: "fixture", github_repository_id: "123" },
  },
};
const metadata = { version: 1, state: "available", digest: "d".repeat(64) };
const guide = { ...metadata, text: "- Synthetic convention\n" };
const snapshot = {
  status: "ok", head_sha: head, branch: binding.branch,
  guide: { ...guide, editable: true, internal: "private" },
};
const publicRead = (status: string, error_count: number, processing_mode: string, args: Record<string, unknown>) =>
  projectLedgerRead("ledger_status", {
    ...snapshot, preflight: { status, error_count },
    ledger: {
      ...layout, processing_mode, included_file_count: 2, operating_currencies: ["USD"], as_of: "2026-07-01",
      account_types: { assets: "Assets", liabilities: "Liabilities", equity: "Equity", income: "Income", expenses: "Expenses" },
      booking: "STRICT", directive_kinds: ["open", "balance"], max_operations: 128, max_argument_bytes: 98304,
    },
  }, binding.branch, args);

for (const status of ["CLEAN", "BALANCE_ERRORS"]) {
  const errors = status === "CLEAN" ? 0 : 1;
  for (const include_guide of [undefined, false, true]) {
    const result = publicRead(status, errors, "default", { include_guide });
    assert.deepEqual(result?.guide, include_guide ? guide : metadata);
  }
}
for (const [status, count, mode] of [
  ["UNCHECKED", 0, "raw"], ["UNCHECKED", 0, "default"], ["BALANCE_ERRORS", 1, "raw"],
  ["BALANCE_ERRORS", 0, "default"], ["CLEAN", 1, "default"], ["ERROR", 1, "default"],
] as const) {
  assert.equal(publicRead(status, count, mode, { include_guide: true })?.guide, undefined);
}

// Only the owner-bound access projection can be looked up by this offline fixture.
const pool = config.standalone ? (await import("../src/db/pool.js")).getPool() : null;
const query = pool?.query;
if (pool) Object.assign(pool, {
  async query(statement: { text: string }) {
    assert.match(statement.text, /JOIN standalone_bindings/);
    return { rows: [{ id: identity.workspaceId, management_enabled: true, management_version: identity.managementId }] };
  },
});
const originalFetch = globalThis.fetch;
let status = "BALANCE_ERRORS";
let branch = binding.branch;
let returnedBinding: unknown = binding;
const calls: string[] = [];
try {
  globalThis.fetch = async (_, init) => {
    const input = JSON.parse(String(init?.body));
    calls.push(input.operation);
    if (config.standalone) assert.deepEqual(input.binding, binding);
    return Response.json({
      ...snapshot, branch, binding: returnedBinding, preflight: { status }, review_diff: true,
      capabilities: ["preflight", "ledger_status", "prepare_guide_change", "prepare_change_set", "apply_sealed_plan"],
    });
  };
  const read = (include = false) => readGuideStatus("owner", "request", target, include, true);
  assert.deepEqual(await read(), { ...identity, head_sha: head, guide: metadata, editable: false });
  assert.deepEqual(await read(true), { ...identity, head_sha: head, guide, editable: false });
  if (config.standalone) {
    const inspection = await inspectStandaloneLedger("owner", "request", binding);
    assert(inspection.status === "ready");
    const tools = standaloneTools(inspection.operations, inspection.proposals, inspection.guide);
    assert(tools.includes("ledger_status") && tools.includes("prepare_change_set"));
    assert(!tools.includes("prepare_guide_change"));
    for (returnedBinding of [undefined, null, {}, { ...binding, source_id: "invalid" }]) {
      await assert.rejects(read(true), error => error instanceof LedgerPreflightError && error.reason === "LEDGER_UNAVAILABLE");
    }
    returnedBinding = { ...binding, source_id: "sha256:" + "3".repeat(64) };
    await assert.rejects(read(true), error => error instanceof LedgerPreflightError && error.reason === "BINDING_MISMATCH");
    returnedBinding = binding;
  }
  for (const change of [{ action: "clear" }, { action: "add", after: "Rule" }] as const) {
    await assert.rejects(prepareGuide("owner", "request", target, {
      ...change, expected_head_sha: head,
    }), GuideUnavailable);
  }
  branch = "other";
  await assert.rejects(read(true), error => error instanceof LedgerPreflightError && error.reason === "BINDING_MISMATCH");
  branch = binding.branch;
  status = "UNCHECKED";
  assert.deepEqual(await read(true), { ...identity, head_sha: head });
  status = "ERROR";
  await assert.rejects(read(true), GuideUnavailable);
  status = "CLEAN";
  assert.deepEqual(await read(true), { ...identity, head_sha: head, guide, editable: true });
  assert(calls.every(operation => operation === "preflight"));
  for (const [code, reason] of [
    ["REPO_UNREACHABLE", "REPO_UNREACHABLE"], ["REPO_AUTH_FAILED", "REPO_AUTH_FAILED"],
    ["BINDING_MISMATCH", "BINDING_MISMATCH"], ["UNKNOWN_FAILURE", "LEDGER_UNAVAILABLE"],
  ]) {
    globalThis.fetch = async () => Response.json({
      status: "error", error: { code, detail: "private runtime diagnostic" },
    }, { status: 503 });
    await assert.rejects(read(true), error => error instanceof LedgerPreflightError
      && error.reason === reason && error.message === "GUIDE_UNAVAILABLE"
      && !JSON.stringify(error).includes("private runtime diagnostic"));
  }
} finally {
  globalThis.fetch = originalFetch;
  if (pool && query) pool.query = query;
}
