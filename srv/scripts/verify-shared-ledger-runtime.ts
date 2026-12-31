/** Requires disposable PostgreSQL, an isolated Agent Core and a fresh local Git fixture. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import Fastify from "fastify";
import pg from "pg";
import { catalog } from "../src/services/ledger-tool-contract.js";

const { STANDALONE_TEST_ADMIN_URL: dbUrl, FIXTURE_HEAD: head, AGENT_CORE_URL: runtime } = process.env;
assert(dbUrl && new URL(dbUrl).hostname === "127.0.0.1" && runtime && /^http:\/\/127\.0\.0\.1:\d+$/.test(runtime));
assert(head && /^[0-9a-f]{40}$/.test(head));
const admin = new pg.Pool({ connectionString: dbUrl });
const database = "shared_runtime_" + randomBytes(10).toString("hex");
const origin = "https://owner.example.test";
const host = new URL(origin).host;
const app = Fastify({ logger: false, disableRequestLogging: true });
let closePool: (() => Promise<void>) | undefined;
let created = false;
let id = 0;
let step = "bootstrap";
try {
  await admin.query('CREATE DATABASE "' + database + '"');
  created = true;
  const target = new URL(dbUrl);
  target.pathname = "/" + database;
  Object.assign(process.env, {
    NODE_ENV: "test", BEANPILOT_STANDALONE: "1", BEANPILOT_DEMO: "0",
    DATABASE_URL: target.toString(), FRONTEND_URL: origin, BETTER_AUTH_URL: origin,
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  });
  const { migrateDatabase } = await import("../src/db/migrate.js");
  closePool = (await import("../src/db/pool.js")).closePool;
  await migrateDatabase();
  const { config } = await import("../src/config.js");
  const { configureStandaloneOwner } = await import("../src/db/standalone.js");
  await (await import("../src/lib/cors-origins.js")).registerBrowserOrigins(app, config);
  await app.register((await import("../src/routes/auth.js")).default);
  await app.register((await import("../src/routes/ledger-access.js")).default);
  await app.register((await import("../src/routes/workspace-activity.js")).default);
  await app.register((await import("../src/routes/mcp-connections.js")).default);
  await app.register((await import("../src/routes/mcp-proposals.js")).default);
  const credentials = { email: "fixture@example.test", password: randomBytes(24).toString("hex") };
  assert((await configureStandaloneOwner("init", credentials)).ok);
  const login = await app.inject({ method: "POST", url: "/api/auth/sign-in/email", headers: { origin, host }, payload: credentials });
  assert.equal(login.statusCode, 200);
  const base = "/mcp/connections";
  const session = login.cookies.map(c => c.name + "=" + c.value).join("; ");
  const list = await app.inject({ method: "GET", url: base, headers: { cookie: session } });
  const cookie = session + "; " + list.cookies.map(c => c.name + "=" + c.value).join("; ");
  const browser = { cookie, host, origin, "x-csrf-token": String(list.json().csrf_token) };
  const get = (url: string) => app.inject({ method: "GET", url, headers: browser });
  const post = (url: string, payload: object) => app.inject({ method: "POST", url, headers: browser, payload });
  step = "connection";
  const expected = (await get("/mcp/ledger")).json().binding;
  const connection = (await post(base, { label: "Fixture", expected_binding: expected })).json().connection;
  step = "native read without a write grant";
  const access = "/workspace/ledger/access";
  const initial = (await get(access)).json();
  assert.equal(initial.kind, "local");
  assert.equal(initial.management_enabled, false);
  assert.equal(initial.head_sha, head);
  const grant = { scopes: ["ledger:read", "ledger:propose"] };
  const tokenPath = base + "/" + connection.id + "/developer-token";
  assert.equal((await post(tokenPath, grant)).statusCode, 409);
  const read = await post(tokenPath, {});
  assert.deepEqual(read.json().scopes, ["ledger:read"]);
  const native = (await get("/mcp/ledger")).json();
  assert(!native.capabilities.tools.some((name: string) => name.startsWith("prepare_") || name === "ledger_simulate"));
  step = "reviewed adoption";
  async function adopt(expectedHead: string) {
    const preview = (await post(access, { action: "preview", access_id: (await get(access)).json().access_id })).json();
    assert.equal(preview.kind, "adopt");
    assert.equal(preview.head_sha, expectedHead);
    assert.ok(preview.existing_files.length >= 2);
    const confirmation = { action: "confirm", preview_id: preview.preview_id };
    assert.equal((await post(access, { ...confirmation, entry_path: "other.bean" })).statusCode, 400);
    const applied = await post(access, confirmation);
    assert.equal(applied.statusCode, 200);
    assert.equal(applied.json().head_sha, expectedHead);
    assert.equal((await post(access, confirmation)).statusCode, 409);
    assert.equal((await get(access)).json().management_enabled, true);
  }
  await adopt(head);
  assert.deepEqual((await get("/mcp/ledger")).json().binding, native.binding);
  const issued = await post(base + "/" + connection.id + "/developer-token", { scopes: ["ledger:read", "ledger:propose"] });
  assert.equal(issued.statusCode, 201);
  const headers = { host, accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25",
    authorization: "Bearer " + issued.json().token };
  async function rpc(method: string, params = {}) {
    const response = await app.inject({ method: "POST", url: "/mcp/c/" + connection.id, headers,
      payload: { jsonrpc: "2.0", id: ++id, method, params } });
    assert.equal(response.statusCode, 200);
    assert(!/runtime_seal|canonical_action|mutation_plan/.test(response.body));
    const data = response.headers["content-type"]?.includes("text/event-stream")
      ? response.body.split("\n").find(line => line.startsWith("data: "))?.slice(6)
      : response.body;
    const { result, error } = JSON.parse(data ?? "");
    assert(!error);
    return result;
  }
  async function call(name: string, args: object = {}, failure = false) {
    step = name;
    const result = await rpc("tools/call", { name, arguments: args });
    assert.equal(Boolean(result.isError), failure);
    return JSON.parse(result.content[0].text);
  }
  step = "existing read grants stay read only";
  const existing = headers.authorization;
  headers.authorization = "Bearer " + read.json().token;
  assert(!(await rpc("tools/list")).tools.some((tool: {name: string}) => tool.name.startsWith("prepare_")));
  assert.equal((await call("ledger_status")).head_sha, head);
  headers.authorization = existing;
  step = "discovery";
  const { tools } = await rpc("tools/list");
  for (const [name, definition] of Object.entries(catalog)) {
    step = "discover " + name;
    assert.deepEqual(tools.find((tool: { name: string }) => tool.name === name)?.inputSchema, definition.inputSchema);
  }
  const status = await call("ledger_status");
  assert.equal(status.head_sha, head);
  const pin = { expected_head_sha: head };
  assert.equal((await call("ledger_accounts", { ...pin, query: "Cash" })).count, 1);
  const inventory = { account: "Assets:Cash", before: "2025-02-01" };
  assert.equal((await call("ledger_inventory", inventory)).units.USD, "100");
  const bql = "SELECT count(*) AS n FROM #transactions";
  assert.equal((await call("ledger_query", { ...pin, bql })).rows[0].n, "1");
  const assertions = await call("ledger_directives", { ...pin, kind: "balance" });
  assert.equal(assertions.total, 2);
  const edits: object[] = [];
  for (const row of assertions.rows) {
    const { entry } = await call("ledger_get_directive", { ...pin, ref: row.ref });
    assert.equal(entry.editable, true);
    const target = { ref: row.ref, revision: entry.revision };
    edits.push(entry.date === "2025-02-01"
      ? { ...target, op: "replace", reason: "核对了原始月结单", directive: "2025-02-01 balance Assets:Cash 162 USD" }
      : { ...target, op: "delete", reason: "Intraday observation only" });
  }
  const batch = Array.from({ length: 62 }, (_, i) => ({ op: "insert",
    directive: '2025-01-15 * "合成样例 ' + i + '"\n  Assets:Cash  1 USD\n  Income:Test' }));
  const invalidEdit = { ...pin, operations: [batch[0], { op: "insert", directive: '2025-01-02 note Assets:Missing "marker"' }] };
  const failed = await call("ledger_simulate", invalidEdit);
  assert(failed.validation.issues.some((issue: { code: string; operation_index: number }) =>
    issue.operation_index === 1 && issue.code === "unknown_account"));
  assert.equal(failed.impact, null);
  const denied = await call("prepare_change_set", invalidEdit, true);
  assert(!/Assets:Missing|marker/.test(JSON.stringify(denied)));
  assert.deepEqual(denied.error.details.validation.issues, failed.validation.issues);
  const invalid = await call("ledger_simulate", { ...pin, operations: batch });
  assert.equal(invalid.validation.status, "failed");
  assert.equal(invalid.impact.assertions.total, 2);
  const request = { ...pin, operations: [...batch, ...edits] };
  const simulation = await call("ledger_simulate", { ...request, bql });
  assert.equal(simulation.validation.status, "validated");
  assert.equal(simulation.query.rows[0].n, "63");
  const pending = await call("prepare_change_set", request);
  assert.equal(pending.status, "approval_required");
  assert(!/合成样例|monthly|Intraday|review_reason|diff/.test(JSON.stringify(pending)));
  const path = "/mcp/proposals/" + pending.proposal.id;
  const review = (await get(path)).json().proposal.review;
  assert.equal(review.operations.length, 64);
  assert.equal(review.validation.historical_edit_count, 2);
  assert.deepEqual(review.impact, simulation.impact);
  assert(review.diff.includes("合成样例 61") && review.diff.includes("-2025-03-01 balance"));
  assert.equal((await call("ledger_status")).head_sha, head);

  step = "owner decision";
  const decision = { idempotency_key: randomBytes(16).toString("hex") };
  const response = await post(path + "/approve", decision);
  assert([200, 202].includes(response.statusCode));
  const operation = response.json().operation;
  assert.equal(operation.status, "succeeded");
  assert.equal((await post(path + "/approve", decision)).json().operation.id, operation.id);
  const result = await call("operation_get", { operation_id: operation.id });
  assert.equal(result.receipt.status, "published");
  const updated = await call("ledger_status");
  assert.notEqual(updated.head_sha, head);
  assert.equal(updated.head_sha, result.receipt.commit_sha);
  assert.equal((await call("ledger_inventory", inventory)).units.USD, "162");
  assert.equal((await call("ledger_directives", { kind: "balance" })).total, 1);
  assert.equal((await call("ledger_directives", { text: "Preserve opening" })).total, 1);
  assert.equal((await call("prepare_change_set", request, true)).error.code, "CONCURRENT_REVISION");
  const guide = await call("prepare_guide_change", {
    expected_head_sha: updated.head_sha, action: "add", after: "Ask about the coverage period.",
  });
  step = "separate guide decision";
  assert.equal((await post("/mcp/proposals/" + guide.proposal.id + "/reject", {})).json().proposal.status, "rejected");
  assert.equal((await call("ledger_status")).head_sha, updated.head_sha);
  const beforeDisable = await call("prepare_guide_change", {
    expected_head_sha: updated.head_sha, action: "add", after: "Do not replay after re-enabling.",
  });
  step = "disable invalidates old approvals";
  assert.equal((await post(access, { action: "disable", access_id: (await get(access)).json().access_id })).statusCode, 200);
  assert.equal((await get(access)).json().management_enabled, false);
  assert(!(await rpc("tools/list")).tools.some((tool: {name: string}) => tool.name.startsWith("prepare_")));
  assert.equal((await call("ledger_status")).head_sha, updated.head_sha);
  await adopt(updated.head_sha);
  assert.equal((await get("/mcp/proposals/" + beforeDisable.proposal.id)).statusCode, 409);
  const stale = await post("/mcp/proposals/" + beforeDisable.proposal.id + "/approve",
    { idempotency_key: randomBytes(16).toString("hex") });
  assert.equal(stale.statusCode, 409);
  assert.equal((await call("ledger_status")).head_sha, updated.head_sha);
  assert.equal((await call("operation_get", { operation_id: operation.id })).receipt.commit_sha, updated.head_sha);
  const activity = (await get("/workspace/activity")).json().events;
  assert(activity.some((event: { outcome: string }) => event.outcome === "disabled"));
  console.log("Shared runtime passed. FastAPI, Git, MCP, PostgreSQL, 64 changes, single publish and stale rejection.");
} catch (error) {
  // Assertion values can contain synthetic ledger text or ephemeral credentials.
  const line = error instanceof Error ? /verify-shared-ledger-runtime\.ts:(\d+)/.exec(error.stack ?? "")?.[1] : null;
  console.error("Shared runtime fixture failed at " + step + " (request " + id + ", line " + line + ")");
  process.exitCode = 1;
} finally {
  await app.close();
  await closePool?.();
  try { if (created) await admin.query('DROP DATABASE "' + database + '"'); }
  finally { await admin.end(); }
}
