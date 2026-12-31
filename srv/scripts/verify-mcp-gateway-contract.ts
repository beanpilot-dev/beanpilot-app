/** Offline discovery against the actual MCP SDK. No application DB or remote service. */
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { guideChangeSchema, projectGuide } from "../src/services/ledger-guide-contract.js";
import { catalog, maxOperations, projectLedgerRead, readOperations, toolSchema } from "../src/services/ledger-tool-contract.js";

Object.assign(process.env, {
  NODE_ENV: "test", BEANPILOT_STANDALONE: "0", BEANPILOT_DEMO: "0",
  FRONTEND_URL: "https://app.example.test", BETTER_AUTH_URL: "https://app.example.test",
  // SDK discovery calls the server directly. Skip the OAuth plugin's database seed.
  MCP_ENABLED: "false", SITE_URL: "", MCP_PUBLIC_BASE_URL: "", BETTER_AUTH_TRUSTED_ORIGINS: "",
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  MCP_PROPOSAL_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  LEDGER_RUNTIME_SECRET: randomBytes(32).toString("hex"),
});
const {
  approvalRequiredResult, createLedgerMcpServer, McpRuntimeError,
  parsePreparedRuntimeProposal, parseRuntimeResponse,
} = await import("../src/services/mcp-gateway.js");

async function discover(scopes: string[], managed = true) {
  const handler = createMcpHandler(() => createLedgerMcpServer(scopes, undefined, managed), {
    legacy: "stateless", responseMode: "json",
  });
  const result = await handler.fetch(new Request("https://example.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  }));
  assert.equal(result.status, 200);
  const body = await result.text();
  const data = body.startsWith("{") ? body : body.split("\n").find(line => line.startsWith("data: "))?.slice(6);
  assert(data);
  const payload = JSON.parse(data);
  if (!scopes.length && payload.error?.code === -32601) return [];
  assert(!payload.error, JSON.stringify(payload.error));
  return payload.result.tools as Array<{ name: string; inputSchema: unknown; description: string }>;
}

assert.deepEqual(await discover([]), []);
const read = await discover(["ledger:read"]);
assert.deepEqual(read.map(t => t.name).sort(), [...readOperations].sort());
const native = await discover(["ledger:read", "ledger:propose"], false);
assert.deepEqual(native.map(t => t.name).sort(), [
  ...readOperations.filter(name => name !== "ledger_simulate"), "proposal_get", "operation_get",
].sort());
const listed = await discover(["ledger:read", "ledger:propose"]);
assert.deepEqual(listed.map(t => t.name).sort(), [...Object.keys(catalog), "proposal_get", "operation_get"].sort());
for (const [name, definition] of Object.entries(catalog)) {
  const tool = listed.find(t => t.name === name);
  assert(tool, name);
  assert.deepEqual(tool.inputSchema, definition.inputSchema, name);
  assert.equal(tool.description, definition.description, name);
}
assert(!listed.some(t => /apply|commit|publish|_report$/.test(t.name)));

const head = "b".repeat(40);
const ref = "dir1_" + "b".repeat(64);
const revision = "sha256:" + "a".repeat(64);
const directive = '2026-09-14 * "Shares"\n  Assets:Shares  1.01 FOO {188.79365 EUR, 2026-10-06, "lot-1"}\n  Assets:Cash';
const insert = { op: "insert", directive };
const remove = { op: "delete", ref, revision, reason: "Duplicate" };
const replace = { ...remove, op: "replace", directive };
const valid = { operations: [insert, remove, replace], expected_head_sha: head };
const validate = toolSchema("prepare_change_set")["~standard"].validate;
const accepted = await validate(valid);
assert(!accepted.issues);
assert.deepEqual(accepted.value, valid);
assert.deepEqual((await validate({ ...valid, operations: Array(maxOperations).fill(insert) })).issues, undefined);
for (const args of [
  {}, { operations: [insert] }, { ...valid, expected_head_sha: "HEAD" },
  { ...valid, commit_message: "arbitrary" }, { ...valid, unsafe: "private-marker" },
  { ...valid, operations: [] }, { ...valid, operations: Array(maxOperations + 1).fill(insert) },
  ...[
    { ...insert, path: "/etc/passwd" }, { ...insert, directive: "" }, { op: "delete", ref, revision },
    { ...remove, revision: "x" }, { ...remove, directive }, { ...replace, reason: "\n" },
    { ...insert, approved: true }, { ...remove, reason: "" }, { ...replace, ref: "wrong" },
    { kind: "balance_update" }, { kind: "create_transaction", transaction: {} },
  ].map(operation => ({ ...valid, operations: [operation] })),
]) {
  const error = await validate(args);
  assert(error.issues?.length, "Unknown or invalid edit accepted");
  assert(!JSON.stringify(error.issues).includes("private-marker"));
}

for (const [name, args] of [
  ["ledger_query", { bql: "SELECT date, account" }],
  ["ledger_simulate", { ...valid, bql: "SELECT date" }],
  ["ledger_accounts", { query: "sample", limit: 100 }],
  ["ledger_directives", { date_from: "2026-06-01", kind: "event" }],
  ["ledger_get_directive", { ref }],
  ["ledger_inventory", { account: "Assets:Cash", before: "2026-01-01" }],
  ["ledger_status", { include_guide: true }],
] as const) {
  const schema = toolSchema(name)["~standard"];
  const result = await schema.validate(args);
  assert(!result.issues);
  assert.deepEqual(result.value, args);
  assert((await schema.validate({ ...args, owner: "private" })).issues);
}

const snapshot = { status: "ok", head_sha: head, branch: "main" };
const accounts = {
  ...snapshot, as_of: "2026-07-01", offset: 0, count: 1, total: 1, truncated: false,
  rows: [{
    account_name: "Money:Future", match_basis: "prefix", status: "not_yet_open", open_date: "2026-08-01",
    close_date: null, has_postings: false, declared_currencies: [], display_name: null, within_conversation_scope: true,
  }],
};
assert.deepEqual(projectLedgerRead("ledger_accounts", accounts, "main", { as_of: accounts.as_of }), accounts);
assert.equal(projectLedgerRead("ledger_accounts", accounts, "main", { as_of: "2026-07-02" }), null);
assert.equal(projectLedgerRead("ledger_accounts", { ...accounts, as_of: "2026-02-29" }, "main", {}), null);
const query = { ...snapshot, count: 1, rows: [{ arbitrary: "1.23000000000" }] };
const injected = { action: { private: "canary" }, binding: {}, internal: 42, diagnostics: "hidden" };
assert.deepEqual(projectLedgerRead("ledger_query", { ...query, ...injected }, "main", {}), query);
for (const result of [{ ...query, count: 0 }, { ...query, branch: "other" },
  { ...query, rows: [injected] }, { ...query, error: "secret" }, { ...query, status: "approval_required" }]) {
  assert.equal(projectLedgerRead("ledger_query", result, "main", {}), null);
}
assert.equal(projectLedgerRead("ledger_query", query, "main", { expected_head_sha: "0".repeat(40) }), null);
const page = { rows: [], total: 0, truncated: false };
const review = {
  title: "Test", owner: "user", branch: "main", base_head_sha: head, diff: "diff",
  operations: [{ kind: "transaction", type: "insert", summary: "Insert", diff: directive }],
  target_files: ["data/agent_inc/2026-01.beancount"],
  validation: { status: "validated", operation_count: 1, historical_edit_count: 0, transaction_count: 1,
    assertion_count: 0, account_closure_count: 0, error_count: 0 },
  impact: { assertions: page, positions: page, padding: page },
};
const action = {
  action_type: "change_set", schema_version: 1, digest: "fixture", signature: "fixture",
  expires_at: new Date(Date.now() + 60_000).toISOString(),
  execution_spec: { mutation_plan: { operations: [insert], preconditions: [{}], output_digest: "0".repeat(64) },
    runtime_binding: {} },
  display: { kind: "change_set_preview", review },
};
const preview = { ...snapshot, status: "approval_required", review, action, base_head_sha: head };
const args = { operations: [insert], expected_head_sha: head };
assert.equal(parsePreparedRuntimeProposal(preview, args).baseHeadSha, head);
for (const other of [{ ...args, expected_head_sha: "a".repeat(40) }, { ...args, operations: [remove] },
  { ...args, operations: [{ ...insert, directive: "other" }] }, { ...args, operations: [insert, insert] }]) {
  assert.throws(() => parsePreparedRuntimeProposal(preview, other), McpRuntimeError);
}
const old = directive + "\n";
const fingerprint = "sha256:" + createHash("sha256").update(old).digest("hex");
const historical = {
  ...review,
  validation: { ...review.validation, historical_edit_count: 1 },
  operations: [{
    type: "delete", kind: "transaction", summary: "Delete", risk: "high", diff: old, old_directive: old,
    source_path: review.target_files[0], source_start_line: 1, ref, revision: fingerprint, review_reason: remove.reason,
  }],
};
const removal = { ...preview, review: historical,
  action: { ...action, display: { ...action.display, review: historical } } };
const correct = { ...remove, revision: fingerprint };
assert.equal(parsePreparedRuntimeProposal(removal, { ...args, operations: [correct] }).baseHeadSha, head);
for (const other of [remove, { ...correct, ref: "dir1_" + "0".repeat(64) }, { ...correct, reason: "other" }]) {
  assert.throws(() => parsePreparedRuntimeProposal(removal, { ...args, operations: [other] }), McpRuntimeError);
}
for (const invalid of [{}, { ...preview, review: { ...review, diff: "forged" } }, { ...preview, action: {} },
  { ...preview, base_head_sha: "a".repeat(40) }, { ...preview, status: "ok" }]) {
  assert.throws(() => parsePreparedRuntimeProposal(invalid, args), McpRuntimeError);
}
const response = Response.json({ status: "error", error: { code: "INVALID_DIRECTIVE", message: "private",
  details: { operation_index: 127, private: "secret", path: "arguments.oops" } } }, { status: 400 });
await assert.rejects(parseRuntimeResponse(response), (error: unknown) => {
  assert(error instanceof McpRuntimeError);
  assert.deepEqual(error.payload.error.details, { operation_index: 127, path: "operations[127]" });
  assert(!/private|secret|oops/.test(String(error)));
  return true;
});
for (const reply of [new Response("private", { status: 502 }), Response.json({ status: "error", error: { code: "SENSITIVE" } })]) {
  await assert.rejects(parseRuntimeResponse(reply), (error: unknown) => error instanceof McpRuntimeError
    && error.payload.error.code === "RUNTIME_INVALID_RESPONSE" && !/private|SENSITIVE/.test(String(error)));
}
const approval = approvalRequiredResult({ id: "proposal_1" }, "https://app.example/approve/proposal_1");
const approvalPayload = JSON.parse(approval.content[0]?.text ?? "null");
assert.equal(approvalPayload.status, "approval_required");
assert.equal(approvalPayload.approval_url, "https://app.example/approve/proposal_1");

const status = { version: 1, state: "available", digest: "1".repeat(64) };
const marked = { ...status, text: "private-fixture", extra: "untrusted" };
assert.deepEqual(projectGuide(marked), status);
assert.deepEqual(projectGuide(marked, true), { ...status, text: marked.text });
assert.equal(projectGuide(undefined, true), undefined);
assert.deepEqual(projectGuide({ ...marked, state: "absent" }, true), { version: 1, state: "absent" });
for (const text of [undefined, "x".repeat(8193), "油".repeat(3000), "x\0y"]) {
  assert.throws(() => projectGuide({ ...marked, text }, true));
}
const edit = { action: "replace", before: "a", after: "b", expected_head_sha: head };
assert(guideChangeSchema.safeParse(edit).success);
for (const invalid of [{ ...edit, before: undefined }, { ...edit, action: "clear" }, { ...edit, path: "other" },
  { ...edit, expected_head_sha: "HEAD" }, { ...edit, after: "x\ny" }, { ...edit, after: "x".repeat(501) }]) {
  assert(!guideChangeSchema.safeParse(invalid).success);
}
const { publicationResult } = await import("../src/services/ledger-publication.js");
const receipt = { status: "published", commit_sha: "e".repeat(40), branch: "main", operation_id: "one" };
const published = (body: unknown, status = 200) =>
  publicationResult({ status, ok: status >= 200 && status < 300 }, body, "one", "main", head);
const failure = (code: string) => ({ status: "error", error: { code } });
assert.deepEqual(published({ status: "ok", receipt: { ...receipt, changed_paths: ["private"] } }),
  { outcome: "succeeded", receipt });
for (const body of [
  null, { status: "ok" }, { status: "ok", receipt: {} },
  { status: "ok", receipt, error: { code: "REPO_AUTH_FAILED" } },
  { status: "ok", receipt, publication_outcome: "not_published" },
  { status: "ok", receipt, failure_code: "PUBLICATION_CONFLICT" },
  { status: "ok", receipt: { ...receipt, failure_code: "LOCAL_COMMIT_FAILED" } },
  { ...failure("LOCAL_COMMIT_FAILED"), publication_outcome: "published" },
  { status: "ok", receipt: { ...receipt, branch: "other" } },
  { status: "ok", receipt: { ...receipt, operation_id: "two" } },
  { status: "ok", receipt: { ...receipt, commit_sha: head } },
  { status: "ok", receipt: { ...receipt, commit_sha: "bad" } },
  { ...failure("LOCAL_COMMIT_FAILED"), receipt },
  failure("PUBLICATION_UNCONFIRMED"), failure("private"), { status: "APPLIED", result: receipt },
]) {
  assert.deepEqual(published(body), { outcome: "unknown" });
}
assert.deepEqual(published({ status: "ok", receipt }, 500), { outcome: "unknown" });
assert.deepEqual(published(failure("LOCAL_COMMIT_FAILED"), 500), { outcome: "unknown" });
assert.deepEqual(published(failure("LOCAL_COMMIT_FAILED"), 409), { outcome: "failed", code: "LOCAL_COMMIT_FAILED" });
assert.deepEqual(published(failure("CONCURRENT_REVISION")), { outcome: "failed", code: "CONCURRENT_REVISION" });

await import("./verify-balance-repair-guide.js");
console.log("MCP discovery, schema parity, projections, repair guide access, browser-only approvals and verified receipts passed");
