/** Real owner session, credentials and MCP transport. Only the private runtime is synthetic. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import Fastify from "fastify";
import pg from "pg";

const adminUrl = process.env.STANDALONE_TEST_ADMIN_URL;
if (!adminUrl) throw new Error("STANDALONE_TEST_ADMIN_URL required. Refusing the application database.");
const admin = new pg.Pool({ connectionString: adminUrl });
const database = `standalone_mcp_${process.pid}_${randomBytes(6).toString("hex")}`;
const origin = "https://owner.example.test";
const host = new URL(origin).host;
const runtime = "http://runtime.invalid";
const app = Fastify({ logger: false, disableRequestLogging: true });
const originalFetch = globalThis.fetch;
let closePool: (() => Promise<void>) | undefined;
let created = false;
let step = "migrate isolated database";
try {
  await admin.query(`CREATE DATABASE "${database}"`);
  created = true;
  const target = new URL(adminUrl);
  target.pathname = "/" + database;
  Object.assign(process.env, {
    NODE_ENV: "test", BEANPILOT_STANDALONE: "1", BEANPILOT_DEMO: "0",
    DATABASE_URL: target.toString(), FRONTEND_URL: origin, BETTER_AUTH_URL: origin,
    MCP_PUBLIC_BASE_URL: "https://unused.invalid/mcp", AGENT_CORE_URL: runtime,
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), LEDGER_RUNTIME_SECRET: randomBytes(32).toString("hex"),
    RATE_LIMIT_CACHE_WARMUP_MAX: "100", RATE_LIMIT_AUTH_MAX: "100",
  });
  delete process.env.MCP_ENABLED;
  const { migrateDatabase } = await import("../src/db/migrate.js");
  const pool = await import("../src/db/pool.js");
  closePool = pool.closePool;
  await migrateDatabase();
  const db = pool.getPool();
  const { config } = await import("../src/config.js");
  const { getDb } = await import("../src/db/drizzle.js");
  const { configureStandaloneOwner, getStandaloneOwner } = await import("../src/db/standalone.js");
  const connections = await import("../src/db/mcp-connections.js");
  const { resolveMcpConnectionForUser, resolveStandaloneMcpConnection } = await import("../src/services/mcp-connections.js");
  const { registerBrowserOrigins } = await import("../src/lib/cors-origins.js");
  await registerBrowserOrigins(app, config);
  await app.register((await import("../src/routes/auth.js")).default);
  await app.register((await import("../src/routes/mcp-connections.js")).default);
  await app.register((await import("../src/routes/mcp-proposals.js")).default);
  assert(config.mcpEnabled && !config.mcpOAuthEnabled);
  assert.equal(config.mcpPublicBaseUrl, origin + "/api/mcp");

  step = "bind synthetic runtime";
  const initial = { source_id: "sha256:" + "1".repeat(64), branch: "books", config_version: "sha256:" + "2".repeat(64) };
  const full = ["preflight", "search_accounts", "search_transactions", "get_transaction", "run_report", "prepare_change_set", "apply_sealed_plan"];
  const reads = ["ledger_status", "ledger_accounts", "ledger_transactions", "ledger_transaction_get", "ledger_report"];
  let binding = initial;
  let capabilities = full;
  let head = "a".repeat(40);
  let privateError = false;
  let pageSize = 1;
  let sourcePath = "data/fixture.bean";
  const canary = { internal: "sensitive-fixture", action: { diagnostic: "sensitive-fixture" } };
  const candidate = {
    account_name: "sample", match_basis: "prefix", status: "open", open_date: null, close_date: null,
    declared_currencies: [], has_postings: true, display_name: null, within_conversation_scope: true,
    ...canary,
  };
  const summary = {
    transaction_ref: "synthetic", date: "2026-01-02", payee: null, narration: "fixture",
    postings: [{ account: "sample", amount: "1 USD", ...canary }], ...canary,
  };
  const posting = {
    account: "sample", units: { number: "1", currency: "USD", ...canary }, metadata: canary,
    cost: "booked", cost_basis: { number: "1.2300", currency: "EUR", date: "2026-01-01", label: "lot", ...canary },
    ...canary,
  };
  let onQuery: (() => Promise<void>) | undefined;
  let onPreflight: ((includeGuide: boolean) => Promise<void>) | undefined;
  let reviewDiff = false;
  let guideEnabled = false;
  const privateRule = "guide-only-fixture";
  let guideDigest = "d".repeat(64);
  let outcome = "ok";
  const applies: string[] = [];
  const patch = "diff --git a/file b/file\n@@ -1 +1 @@\n-before\n+review-only\n";
  const operations: string[] = [];
  const invalid: string[] = [];
  let userId = "";
  globalThis.fetch = async (url, init) => {
    if (String(url) !== runtime + "/ledger/v1/execute") {
      invalid.push("external request");
      throw new Error("Unexpected destination");
    }
    const input = JSON.parse(String(init?.body));
    const headers = new Headers(init?.headers);
    if (init?.method !== "POST" || init.redirect !== "error" || headers.get("x-agent-core-secret") !== config.ledgerRuntimeSecret
      || headers.get("x-request-id") !== input.request_id || input.protocol_version !== "ledger.v1"
      || (userId && input.user_id !== userId)
      || Object.keys(input).some(key => !["protocol_version", "request_id", "execution_id", "operation", "user_id", "binding", "arguments",
        ...(input.operation === "apply_sealed_plan" ? ["sealed_action", "expected_head_sha"] : [])].includes(key))) {
      invalid.push("private envelope");
    }
    operations.push(input.operation);
    const snapshot = { status: "ok", head_sha: head, branch: binding.branch };
    if (input.operation === "identify_binding" || input.operation === "preflight") {
      if (input.operation === "identify_binding" ? input.binding !== undefined : JSON.stringify(input.binding) !== JSON.stringify(initial)) {
        invalid.push("binding assertion");
      }
      const result = { ...snapshot, binding,
        ...(guideEnabled && input.operation === "preflight" && { guide: {
          version: 1, state: "available", digest: guideDigest, text: privateRule, ...canary,
        } }), preflight: { status: "CLEAN" }, capabilities, internal: "sensitive-fixture",
        ...(reviewDiff && input.operation === "preflight" && { review_diff: true }) };
      if (input.operation === "preflight" && onPreflight) await onPreflight(input.arguments?.include_guide === true);
      return Response.json(result);
    }
    if (input.operation === "prepare_guide_change") {
      const { expected_head_sha, ...edit } = input.arguments;
      if (expected_head_sha !== head || !guideEnabled || JSON.stringify(input.binding) !== JSON.stringify(initial)) {
        invalid.push("invalid guide prepare");
      }
      const target_file = "data/agent_inc/LEDGER.md";
      const digests = { old_digest: guideDigest, new_digest: (edit.action === "add" ? "e" : "d").repeat(64) };
      const review = {
        title: "Ledger memory", owner: userId, branch: binding.branch, base_head_sha: head, diff: patch,
        guide: { ...edit, ...digests, created: false, deleted: false },
        target_files: [target_file], validation: { status: "CLEAN" }, operations: [{ kind: "guide_change" }],
      };
      return Response.json({ ...snapshot, status: "approval_required", review, base_head_sha: head, action: {
        action_type: "guide_change", schema_version: 1, runtime_seal: "hmac-sha256:" + "1".repeat(64),
        digest: "fixture", signature: "fixture", expires_at: new Date(Date.now() + 120_000).toISOString(),
        display: { kind: "guide_change_preview", review },
        execution_spec: {
          runtime_binding: { owner: userId, deployment: initial, branch: binding.branch, base_head_sha: head },
          mutation_plan: { kind: "guide_change", target_file, ...edit, ...digests },
        },
      } });
    }
    if (input.operation === "prepare_change_set") {
      if (outcome === "invalid") return Response.json({
        status: "error", error: { code: "VALIDATION_FAILED", message: "sensitive-fixture",
          details: { operation_index: 0, ...canary } },
      }, { status: 400 });
      if (!reviewDiff || JSON.stringify(input.binding) !== JSON.stringify(initial)
        || input.arguments.operations[0]?.kind !== "open_account") invalid.push("invalid prepare");
      const review = {
        title: "Preview", owner: userId, branch: binding.branch, base_head_sha: head,
        operations: [{
          kind: "open_account", diff: "review-only", warning: "review notice", risk: "high",
          current_balance: "before", target_balance: "after", adjustment: "change", ...canary,
        }],
        target_files: ["data/agent_inc/fixture.bean"], validation: { status: "validated", ...canary },
        ...(outcome !== "missing_diff" && { diff: patch }), ...canary,
      };
      const action = {
        action_type: "change_set", schema_version: 1, runtime_seal: "hmac-sha256:" + "1".repeat(64),
        digest: "fixture", signature: "fixture", expires_at: new Date(Date.now() + 120_000).toISOString(),
        display: { kind: "change_set_preview", review },
        execution_spec: {
          runtime_binding: { owner: userId, deployment: initial, branch: binding.branch, base_head_sha: head },
          mutation_plan: { preconditions: [canary] },
        },
      };
      return Response.json({ ...snapshot, status: "approval_required", review, base_head_sha: head, action });
    }
    if (input.operation === "apply_sealed_plan") {
      applies.push(input.execution_id);
      const sealed = input.sealed_action;
      if (!reviewDiff || JSON.stringify(input.binding) !== JSON.stringify(initial)
        || input.expected_head_sha !== head || sealed.owner_user_id !== userId
        || sealed.branch !== initial.branch || sealed.base_head_sha !== head
        || sealed.canonical_action.display.review.diff !== patch || !sealed.payload_digest || Object.keys(sealed).length !== 5) {
        invalid.push("invalid approval");
      }
      if (outcome === "lost") throw new Error("sensitive-fixture");
      if (outcome === "ok" || outcome === "wrong_receipt") return Response.json({
        ...snapshot, receipt: { status: "published", commit_sha: "c".repeat(40), branch: binding.branch,
          operation_id: outcome === "ok" ? input.execution_id : "other", ...canary },
      });
      return Response.json({ status: "error", error: { code: outcome, message: "sensitive-fixture" } });
    }
    if (!capabilities.includes(input.operation) || !full.slice(1, 5).includes(input.operation)
      || JSON.stringify(input.binding) !== JSON.stringify(initial) || !input.request_id.startsWith("mcp-check-")) {
      invalid.push("forbidden dispatch");
    }
    if (privateError) return Response.json({ status: "error", error: { code: "FAILED", message: "sensitive-fixture" } });
    if (onQuery) await onQuery();
    const page = { count: pageSize, total: pageSize + 1, ...canary };
    const results = { ...page, status: "SUCCESS", truncated: true, omitted: 1, error: null };
    const limit = input.arguments.limit ?? 20;
    if (input.operation === "run_report") {
      const report_kind = input.arguments.report_kind;
      const row = report_kind === "account_activity" ? summary
        : ["account_balance", "trial_balance"].includes(report_kind)
          ? { account: "sample", balance: "1 USD", ...canary }
          : { account: "sample", total: "1 USD", ...canary };
      return Response.json({
        ...snapshot, report_kind, rows: Array(pageSize).fill(row), ...page,
        ...(report_kind !== "account_activity" && { truncated: true }),
      });
    }
    if (input.operation === "search_accounts") return Response.json({ ...snapshot, ...canary, result: {
      ...results, query: "sample", account_type: "", lifecycle_status: "open", limit,
      candidates: Array(pageSize).fill(candidate),
    } });
    if (input.operation === "search_transactions") return Response.json({ ...snapshot, ...canary, result: {
      ...results, rows: Array(pageSize).fill(summary),
      filters_applied: { account: null, date_from: null, date_to: null, narration_contains: null, limit, ...canary },
    } });
    const transaction = {
      ...summary, directive: "fixture", revision_fingerprint: "sha256:" + "3".repeat(64), source_path: sourcePath,
      source_start_line: 3, source_end_line: 7, tags: [], links: [], metadata: canary, postings: [posting],
    };
    return Response.json({ ...snapshot, ...canary, result: {
      ...results, ...transaction, count: 1, total: 1, truncated: false, omitted: 0, transaction, rows: [transaction],
    } });
  };
  const credentials = { email: "fixture@example.test", password: randomBytes(24).toString("hex") };
  assert((await configureStandaloneOwner("init", credentials)).ok);
  const owner = await getStandaloneOwner();
  assert(owner);
  userId = owner.userId;
  assert.equal(await resolveStandaloneMcpConnection("missing", userId, "fixture-owner"), null);

  step = "owner session and CSRF";
  const base = "/mcp/connections";
  const login = await app.inject({ method: "POST", url: "/api/auth/sign-in/email", headers: { origin, host }, payload: credentials });
  assert.equal(login.statusCode, 200);
  const session = login.cookies.map(c => c.name + "=" + c.value).join("; ");
  const list = await app.inject({ method: "GET", url: base, headers: { cookie: session } });
  assert.equal(list.statusCode, 200);
  const cookie = session + "; " + list.cookies.map(c => c.name + "=" + c.value).join("; ");
  const browser = { cookie, host, origin, "x-csrf-token": String(list.json().csrf_token) };
  const get = (url: string) => app.inject({ method: "GET", url, headers: browser });
  const post = (url: string, payload: Record<string, unknown> = {}) => app.inject({ method: "POST", url, headers: browser, payload });
  assert.equal((await app.inject({ method: "GET", url: "/mcp/ledger" })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: base, headers: { ...browser, origin: "https://other.invalid" }, payload: { label: "Test" } })).statusCode, 403);
  assert.equal((await app.inject({ method: "POST", url: base, headers: { cookie, origin }, payload: { label: "Test" } })).statusCode, 403);
  const status = await get("/mcp/ledger");
  assert.equal(status.headers["cache-control"], "no-store");
  assert(!status.body.includes("sensitive-fixture"));
  assert.deepEqual(status.json().binding, initial);
  assert.deepEqual(status.json().capabilities, { developer_token: true, oauth: false, scopes: ["ledger:read"], tools: reads });
  for (const key of ["repository_id", "repo", "source_id", "branch", "binding", "workspace_id", "config_version"]) {
    assert.equal((await post(base, { label: "Test", [key]: "other" })).statusCode, 400);
  }

  step = "create and constrain standalone connections";
  const create = async () => {
    const result = await post(base, { label: "Fixture" });
    assert.equal(result.statusCode, 201);
    const row = result.json().connection;
    assert.deepEqual(row.binding, initial);
    assert.equal(row.repository_id, null);
    assert.equal(row.endpoint, origin + "/api/mcp/c/" + row.id);
    return String(row.id);
  };
  const id = await create();
  const other = await create();
  const url = base + "/" + id;
  assert.equal(await resolveMcpConnectionForUser(id, userId, { accessMode: "write" }), null);
  assert.equal(await resolveStandaloneMcpConnection(id, "other", "other-owner"), null);
  for (const column of ["branch", "config_revision", "standalone_source_id"]) {
    await assert.rejects(db.query(`UPDATE mcp_connections SET ${column}='other' WHERE id=$1`, [id]), { code: "23503" });
  }
  await assert.rejects(db.query("UPDATE mcp_connections SET standalone_source_id=NULL"), { code: "23514" });
  await assert.rejects(db.query("UPDATE mcp_connections SET repository_id='other'"), { code: "23514" });
  assert.equal(await connections.revokeMcpConnectionsForWorkspace(owner.workspace.id), 0);
  assert.equal(await connections.revokeMcpConnectionsForRepository(initial.source_id), 0);
  assert.equal(await getDb().transaction(tx => connections.revokeMcpConnectionsForWorkspaceInTransaction(tx, owner.workspace.id)), 0);

  step = "developer credentials";
  const issue = async (connection = id) => {
    const result = await post(base + "/" + connection + "/developer-token");
    assert.equal(result.statusCode, 201);
    assert.equal(result.headers["cache-control"], "no-store");
    assert.deepEqual(result.json().scopes, ["ledger:read"]);
    return result.json() as { id: string; token: string };
  };
  for (const body of [{ scopes: ["ledger:propose"] }, { scopes: ["ledger:read", "ledger:execute"] },
    { repository_id: "other" }, { expires_in_days: 1 }, { scopes: [] }]) {
    assert.equal((await post(url + "/developer-token", body)).statusCode, 400);
  }
  step = "owner sign-out during token preflight";
  onPreflight = async () => { await db.query('DELETE FROM "session"'); };
  assert.equal((await post(url + "/developer-token")).statusCode, 409);
  onPreflight = undefined;
  assert.equal((await db.query("SELECT 1 FROM mcp_developer_tokens")).rowCount, 0);
  const signInAgain = async () => {
    const freshLogin = await app.inject({ method: "POST", url: "/api/auth/sign-in/email", headers: { origin, host }, payload: credentials });
    assert.equal(freshLogin.statusCode, 200);
    browser.cookie = [...freshLogin.cookies, ...list.cookies].map(c => c.name + "=" + c.value).join("; ");
  };
  await signInAgain();
  const first = await issue();
  const setup = await get(url + "/setup");
  assert.equal(setup.statusCode, 200);
  assert(!setup.body.includes(first.token));
  assert.equal(setup.json().oauth_available, false);
  assert.deepEqual(setup.json().clients, []);
  assert.equal((await post(url + "/oauth-clients")).statusCode, 404);
  assert.equal((await get("/mcp/.well-known/oauth-protected-resource")).statusCode, 404);
  assert.equal((await post(url + "/check")).json().ready, true);
  assert.equal((await app.inject({ method: "GET", url: base, headers: { authorization: "Bearer " + first.token } })).statusCode, 401);
  assert.equal((await app.inject({ method: "PATCH", url, headers: browser, payload: { label: "Updated" } })).statusCode, 200);

  step = "MCP discovery and reads";
  let sequence = 0;
  const rpc = async (token: string, method: string, params = {}, connection = id, headers = {}) => {
    sequence++;
    const response = await app.inject({
      method: "POST", url: "/mcp/c/" + connection,
      headers: {
        host, accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25",
        "x-request-id": "mcp-check-" + sequence, ...(token && { authorization: "Bearer " + token }), ...headers,
      },
      payload: { jsonrpc: "2.0", id: sequence, method, params },
    });
    const data = response.headers["content-type"]?.includes("text/event-stream")
      ? response.body.split("\n").find(line => line.startsWith("data: "))?.slice(6)
      : response.body;
    return { statusCode: response.statusCode, body: response.body, json: () => JSON.parse(data ?? "") };
  };
  assert.equal((await rpc("", "tools/list", {}, id, { cookie })).statusCode, 401);
  assert.equal((await rpc(first.token, "tools/list", {}, other)).statusCode, 403);
  assert.equal((await rpc(first.token, "tools/list", {}, id, { host: "other.invalid" })).statusCode, 403);
  const expired = await issue();
  await db.query("UPDATE mcp_developer_tokens SET expires_at=NOW() WHERE id=$1", [expired.id]);
  assert.equal((await rpc(expired.token, "tools/list")).statusCode, 401);
  const overprivileged = await issue();
  await db.query("UPDATE mcp_developer_tokens SET scopes=ARRAY['ledger:read','ledger:execute'] WHERE id=$1", [overprivileged.id]);
  assert.equal((await rpc(overprivileged.token, "tools/list")).statusCode, 401);
  const init = await rpc(first.token, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fixture", version: "1" } });
  assert.equal(init.statusCode, 200);
  assert(init.json().result.capabilities.tools);
  assert.match(init.json().result.instructions, /ledger_status/);
  assert.match(init.json().result.instructions, /approval/);
  const discover = async () => {
    const result = await rpc(first.token, "tools/list");
    assert.equal(result.statusCode, 200);
    return result.json().result.tools.map((tool: { name: string }) => tool.name).sort();
  };
  assert.deepEqual(await discover(), [...reads].sort());
  const call = (name: string, args = {}) => rpc(first.token, "tools/call", { name, arguments: args });
  for (const [index, args] of [{}, { query: "sample" }, { limit: 1 }, { transaction_ref: "synthetic" }, { report_kind: "trial_balance" }].entries()) {
    step = "read " + reads[index];
    const result = await call(reads[index], args);
    assert.equal(result.statusCode, 200);
    assert(!result.body.includes("sensitive-fixture"));
    const data = JSON.parse(result.json().result.content[0].text);
    assert.equal(data.head_sha, head);
    assert.equal(data.branch, initial.branch);
    if (index === 0) assert.deepEqual(data.capabilities, reads);
    if (index === 1) assert.equal(data.result.candidates[0].account_name, candidate.account_name);
    if (index === 2) assert.equal(data.result.rows[0].postings[0].amount, summary.postings[0].amount);
    if (index === 3) {
      assert.equal(data.result.transaction.postings[0].cost_basis.number, posting.cost_basis.number);
      assert.equal(data.result.rows[0].source_path, sourcePath);
      assert.equal(data.result.directive, "fixture");
    }
    if (index === 4) assert.equal(data.rows[0].balance, "1 USD");
  }
  step = "nested result projections and query bounds";
  for (const [name, args] of [
    ["ledger_accounts", { query: "sample" }], ["ledger_transactions", {}],
    ...["trial_balance", "account_balance", "income_statement", "cash_flow", "account_activity"]
      .map(report_kind => ["ledger_report", { report_kind }] as const),
  ] as const) {
    pageSize = 100;
    const valid = await call(name, { ...args, limit: 100 });
    assert(!valid.body.includes("sensitive-fixture"));
    const data = JSON.parse(valid.json().result.content[0].text);
    const page = data.result ?? data;
    assert.equal((page.rows ?? page.candidates).length, 100);
    assert.equal(page.total, 101);
    pageSize = 101;
    const overLimit = await call(name, { ...args, limit: 100 });
    assert(overLimit.json().result.isError && !overLimit.body.includes("sensitive-fixture"));
  }
  pageSize = 1;
  sourcePath = "/private/sensitive-fixture";
  const unsafePath = await call("ledger_transaction_get", { transaction_ref: "synthetic" });
  assert(unsafePath.json().result.isError && !unsafePath.body.includes("sensitive-fixture"));
  sourcePath = "data/fixture.bean";
  step = "closed tool surface";
  const before = operations.length;
  for (const name of ["prepare_change_set", "proposal_apply", "proposal_get", "operation_get", "apply_sealed_plan", "identify_binding"]) {
    const result = (await call(name)).json();
    assert(result.error || result.result?.isError);
  }
  const injected = (await call("ledger_accounts", { query: "sample", repo: { url: "other" } })).json();
  assert(injected.error || injected.result?.isError);
  capabilities = ["preflight", "run_report", "prepare_change_set"];
  assert.deepEqual(await discover(), ["ledger_report", "ledger_status"]);
  const unavailable = (await call("ledger_accounts", { query: "sample" })).json();
  assert(unavailable.error || unavailable.result?.isError);
  assert(operations.slice(before).every(operation => operation === "preflight"));
  capabilities = full;
  privateError = true;
  const failed = await call("ledger_accounts", { query: "sample" });
  assert(failed.json().result.isError && !failed.body.includes("sensitive-fixture"));
  privateError = false;

  step = "review-capable runtime and explicit proposal grant";
  const scopes = ["ledger:read", "ledger:propose"];
  const issueReviewed = async (connection = id) => {
    const result = await post(base + "/" + connection + "/developer-token", { scopes });
    assert.equal(result.statusCode, 201);
    assert.deepEqual(result.json().scopes, scopes);
    return result.json() as { id: string; token: string };
  };
  // Older runtimes can advertise prepare/apply without a final, formatted diff.
  assert.equal((await post(url + "/developer-token", { scopes })).statusCode, 409);
  reviewDiff = true;
  capabilities = full.filter(tool => tool !== "apply_sealed_plan");
  assert.equal((await post(url + "/developer-token", { scopes })).statusCode, 409);
  capabilities = full;
  const reviewed = await issueReviewed();
  const foreign = await issueReviewed(other);
  const tools = [...reads, "prepare_change_set", "proposal_get", "operation_get"];
  assert.deepEqual((await get("/mcp/ledger")).json().capabilities, { developer_token: true, oauth: false, scopes, tools });
  assert.deepEqual(await discover(), [...reads].sort());
  const listed = (await rpc(reviewed.token, "tools/list")).json().result.tools;
  assert.deepEqual(listed.map((tool: { name: string }) => tool.name).sort(), tools.sort());
  const attempt = async (name: string, args: object, token = reviewed.token, connection = id) => {
    const response = await rpc(token, "tools/call", { name, arguments: args }, connection);
    assert(!/sensitive-fixture|review-only|runtime_seal|canonical_action/.test(response.body));
    const { error, result } = response.json();
    return error || result?.isError ? null : JSON.parse(result.content[0].text);
  };
  const proposalArgs = { operations: [{ kind: "open_account", account_name: "Expenses:Fixture", open_date: "2026-01-03", currency: "USD" }] };
  const prepare = async (token = reviewed.token) => {
    const data = await attempt("prepare_change_set", proposalArgs, token);
    assert.equal(data?.status, "approval_required");
    assert.equal(data.approval_url, origin + "/approve/" + data.proposal.id);
    assert.equal(data.proposal.review, undefined);
    return { proposal_id: data.proposal.id as string, path: "/mcp/proposals/" + data.proposal.id };
  };
  for (const name of ["proposal_apply", "apply_sealed_plan"]) assert.equal(await attempt(name, {}), null);
  assert.equal(await attempt("prepare_change_set", proposalArgs, first.token), null);
  assert.equal(await attempt("prepare_change_set", { ...proposalArgs, binding: initial }), null);
  const prepareTool = listed.find((tool: { name: string }) => tool.name === "prepare_change_set");
  assert(!("commit_message" in prepareTool.inputSchema.properties));
  assert.equal(await attempt("prepare_change_set", { ...proposalArgs, commit_message: "unreviewed" }), null);
  outcome = "invalid";
  const invalidPreview = await rpc(reviewed.token, "tools/call", { name: "prepare_change_set", arguments: proposalArgs }, id);
  assert(!invalidPreview.body.includes("sensitive-fixture"));
  const failure = JSON.parse(invalidPreview.json().result.content[0].text);
  assert.equal(failure.error.code, "VALIDATION_FAILED");
  assert.deepEqual(failure.error.details, { operation_index: 0 });
  outcome = "missing_diff";
  assert.equal(await attempt("prepare_change_set", proposalArgs), null);
  assert.equal((await db.query("SELECT 1 FROM mcp_proposals")).rowCount, 0);

  step = "browser-only review and rejection";
  outcome = "ok";
  const { proposal_id, path } = await prepare();
  assert.equal((await attempt("proposal_get", { proposal_id })).status, "active");
  assert.equal(await attempt("proposal_get", { proposal_id }, foreign.token, other), null);
  assert.equal((await app.inject({ method: "GET", url: path })).statusCode, 401);
  const beforeReview = operations.length;
  const detail = await get(path);
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.headers["cache-control"], "no-store");
  assert(!/sensitive-fixture|runtime_seal|canonical_action/.test(detail.body));
  assert.equal(detail.json().proposal.review.diff, patch);
  assert.deepEqual(detail.json().proposal.review.operations, [{
    kind: "open_account", diff: "review-only", warning: "review notice", risk: "high",
    current_balance: "before", target_balance: "after", adjustment: "change",
  }]);
  assert.equal(detail.json().csrf_token, browser["x-csrf-token"]);
  assert.deepEqual(operations.slice(beforeReview), ["preflight"]);
  for (const action of ["approve", "reject"]) {
    const mutate = (headers: Record<string, string>) => app.inject({ method: "POST", url: path + "/" + action, headers, payload: {} });
    assert.equal((await mutate({ ...browser, authorization: "Bearer " + reviewed.token })).statusCode, 401);
    assert.equal((await mutate({ ...browser, origin: "https://other.invalid" })).statusCode, 403);
    assert.equal((await mutate({ ...browser, "x-csrf-token": "bad" })).statusCode, 403);
    assert.equal((await post(path + "/" + action, { sealed_action: canary })).statusCode, 400);
  }
  assert.equal((await post(path + "/reject")).json().proposal.status, "rejected");
  assert.equal((await post(path + "/approve")).statusCode, 409);
  assert.equal((await get(path)).json().proposal.review, null);
  assert.equal(applies.length, 0);

  step = "owner revalidation and token revocation";
  const revocable = await issueReviewed();
  const expiring = await issueReviewed();
  const tokenExpiry = new Date(Date.now() + 60_000);
  await db.query("UPDATE mcp_developer_tokens SET expires_at=$1 WHERE id=$2", [tokenExpiry, expiring.id]);
  const capped = await prepare(expiring.token);
  assert.equal((await get(capped.path)).json().proposal.expires_at, tokenExpiry.toISOString());
  await db.query("UPDATE mcp_developer_tokens SET expires_at=NOW() WHERE id=$1", [expiring.id]);
  assert.equal((await post(capped.path + "/approve")).statusCode, 409);
  assert.equal((await get(capped.path)).json().proposal.status, "invalidated");
  const retired = await prepare(revocable.token);
  const pending = await prepare();
  assert.equal((await post(url + "/developer-token/" + revocable.id + "/revoke")).statusCode, 200);
  assert.equal((await get(retired.path)).json().proposal.status, "invalidated");
  assert.equal((await post(retired.path + "/approve")).statusCode, 409);
  assert.equal((await get(pending.path)).json().proposal.status, "active");
  onPreflight = async () => { throw new Error("sensitive-fixture"); };
  const unavailableReview = await post(pending.path + "/approve");
  assert.equal(unavailableReview.statusCode, 503);
  assert(!unavailableReview.body.includes("sensitive-fixture"));
  onPreflight = async () => { await db.query('DELETE FROM "session"'); };
  const signedOut = await get(pending.path);
  assert.equal(signedOut.statusCode, 403);
  assert(!signedOut.body.includes("review-only"));
  await signInAgain();
  assert.equal((await post(pending.path + "/approve")).statusCode, 403);
  onPreflight = undefined;
  await signInAgain();
  assert.equal((await get(pending.path)).json().proposal.status, "active");
  assert.equal((await db.query("SELECT 1 FROM mcp_operations")).rowCount, 0);
  binding = { ...initial, config_version: initial.source_id };
  assert.equal((await post(pending.path + "/approve")).statusCode, 409);
  binding = initial;
  assert.equal((await get(pending.path)).json().proposal.status, "invalidated");
  assert.equal(applies.length, 0);

  const { sweepStandaloneProposals } = await import("../src/db/standalone-proposals.js");
  const { pendingBodies } = await import("../src/lib/standalone-proposal-memory.js");
  for (const [mode, expected, code] of [
    ["ok", "succeeded", null], ["CONCURRENT_REVISION", "failed", "HEAD_CONFLICT"],
    ["PUBLICATION_CONFLICT", "failed", "HEAD_CONFLICT"], ["PUSH_REJECTED", "failed", "PUSH_REJECTED"],
    ["PROPOSAL_INTEGRITY_FAILED", "failed", "PREVIEW_REQUIRED"],
    ["LOCAL_COMMIT_FAILED", "failed", "LOCAL_COMMIT_FAILED"],
    ["REPO_AUTH_FAILED", "failed", "REPO_AUTH_FAILED"], ["REPO_UNREACHABLE", "failed", "REPO_UNREACHABLE"],
    ["lost", "reconciliation_required", "DISPATCH_OUTCOME_UNKNOWN"],
    ["PUBLICATION_UNCONFIRMED", "reconciliation_required", "DISPATCH_OUTCOME_UNKNOWN"],
    ["wrong_receipt", "reconciliation_required", "DISPATCH_OUTCOME_UNKNOWN"],
  ] as const) {
    step = "publish once, recover receipt: " + mode;
    outcome = mode;
    const proposal = await prepare();
    const beforeApproval: number = applies.length;
    const approve = () => post(proposal.path + "/approve", { idempotency_key: randomBytes(16).toString("hex") });
    const results = await Promise.all([approve(), approve()]);
    assert(results.every(result => [200, 202].includes(result.statusCode)));
    assert.equal(applies.length, beforeApproval + 1);
    const operation_id: string = applies[beforeApproval];
    assert(results.every(result => result.json().operation.id === operation_id));
    assert(!pendingBodies.read(proposal.proposal_id));
    const op = await attempt("operation_get", { operation_id });
    assert.equal(op.status, expected);
    assert.equal(op.failure_code, code);
    assert.deepEqual(op.receipt, code ? null : { status: "published", commit_sha: "c".repeat(40) });
    assert.equal(await attempt("operation_get", { operation_id }, foreign.token, other), null);
    await sweepStandaloneProposals(true);
    assert.equal((await approve()).json().operation.id, operation_id);
    assert.equal((await get(proposal.path)).json().proposal.operation.status, expected);
    assert.equal((await attempt("proposal_get", { proposal_id: proposal.proposal_id })).operation.status, expected);
    assert.equal(applies.length, beforeApproval + 1);
  }
  step = "restart with an unapproved proposal";
  const forgotten = await prepare();
  pendingBodies.clear();
  await sweepStandaloneProposals(true);
  assert.equal((await get(forgotten.path)).json().proposal.failure_code, "PREVIEW_REQUIRED");
  assert.equal((await post(forgotten.path + "/approve")).statusCode, 409);
  for (const table of ["mcp_proposals", "mcp_operations"]) {
    const rows = (await db.query(`SELECT * FROM ${table}`)).rows;
    assert(rows.length && !/sensitive-fixture|review-only|runtime_seal|canonical_action/.test(JSON.stringify(rows)));
  }
  step = "guide capability, default inclusion, opt-out and revision checks";
  outcome = "ok";
  const add = { action: "add", after: privateRule, expected_head_sha: head };
  assert.equal(await attempt("prepare_guide_change", add), null);
  assert.equal(await attempt("prepare_change_set", { ...proposalArgs, expected_head_sha: head }), null);
  assert.equal((await attempt("ledger_status", {})).guide, undefined);
  guideEnabled = true;
  const withGuide = (await rpc(reviewed.token, "tools/list")).json().result.tools;
  assert(withGuide.some((tool: { name: string }) => tool.name === "prepare_guide_change"));
  const statusTool = withGuide.find((tool: { name: string }) => tool.name === "ledger_status");
  assert.equal(statusTool.inputSchema.properties.include_guide.default, true);
  assert(!statusTool.inputSchema.required?.includes("include_guide"));
  assert((await get("/mcp/ledger")).json().capabilities.tools.includes("prepare_guide_change"));
  const metadata = { version: 1, state: "available", digest: guideDigest };
  const expectedGuide = { ...metadata, text: privateRule };
  assert.deepEqual((await attempt("ledger_status", {})).guide, expectedGuide);
  assert.deepEqual((await attempt("ledger_status", {}, first.token)).guide, expectedGuide);
  assert.deepEqual((await attempt("ledger_status", { include_guide: true }, first.token)).guide, expectedGuide);
  assert.deepEqual((await attempt("ledger_status", { include_guide: false }, first.token)).guide, metadata);
  assert.equal(await attempt("ledger_status", { include_guide: "false" }), null);
  const temporary = await issue();
  onPreflight = async includeGuide => {
    if (includeGuide) await db.query("UPDATE mcp_developer_tokens SET revoked_at=NOW() WHERE id=$1", [temporary.id]);
  };
  const revoked = await rpc(temporary.token, "tools/call", { name: "ledger_status", arguments: {} });
  onPreflight = undefined;
  assert.equal(revoked.statusCode, 401);
  assert(!revoked.body.includes(privateRule));
  assert.equal(await attempt("ledger_status", { include_guide: true, path: "other" }), null);
  assert.equal(await attempt("prepare_guide_change", add, first.token), null);
  for (const invalidAdd of [{ ...add, expected_head_sha: "b".repeat(40) }, { ...add, path: "other" }, { ...add, before: privateRule }]) {
    assert.equal(await attempt("prepare_guide_change", invalidAdd), null);
  }
  assert.equal(await attempt("prepare_change_set", { ...proposalArgs, expected_head_sha: "b".repeat(40) }), null);
  const transaction = await attempt("prepare_change_set", { ...proposalArgs, expected_head_sha: head });
  assert.equal(transaction.status, "approval_required");
  assert.equal((await post("/mcp/proposals/" + transaction.proposal.id + "/reject")).statusCode, 200);

  step = "guide browser approval and separately approved undo";
  const guideResult = await attempt("prepare_guide_change", add);
  assert.equal(guideResult?.status, "approval_required");
  const guidePath = "/mcp/proposals/" + guideResult.proposal.id;
  const guideSummary = await attempt("proposal_get", { proposal_id: guideResult.proposal.id });
  assert(!JSON.stringify([guideResult, guideSummary]).includes(privateRule));
  const preview = (await get(guidePath)).json().proposal;
  assert.equal(preview.action_type, "guide_change");
  assert.equal(preview.review.guide.after, privateRule);
  assert.equal(preview.review.diff, patch);
  assert.equal((await post(guidePath + "/undo")).statusCode, 409);
  const appliedBefore = applies.length;
  const publication = await post(guidePath + "/approve");
  assert.equal(publication.json().operation.status, "succeeded");
  assert.equal(applies.length, appliedBefore + 1);
  assert(!publication.body.includes(privateRule));
  head = "c".repeat(40);
  guideDigest = "e".repeat(64);
  assert.equal((await post(guidePath + "/undo", { after: "wrong" })).statusCode, 400);
  const undone = await post(guidePath + "/undo");
  assert.equal(undone.statusCode, 200);
  assert.equal(undone.json().proposal.review.guide.action, "remove");
  assert.equal(undone.json().proposal.review.guide.before, privateRule);
  assert.equal(applies.length, appliedBefore + 1);
  assert.equal((await post("/mcp/proposals/" + undone.json().proposal.id + "/reject")).statusCode, 200);
  assert.equal((await post(guidePath + "/undo")).statusCode, 409);
  const stored = await db.query("SELECT * FROM mcp_proposals WHERE action_type='guide_change'");
  assert.equal(stored.rowCount, 2);
  assert(!JSON.stringify(stored.rows).includes(privateRule));
  assert(stored.rows.every(row => row.encrypted_payload === null && row.payload_storage === "memory"));
  guideEnabled = false;
  reviewDiff = false;

  step = "binding drift";
  for (const change of [{ branch: "other" }, { source_id: initial.config_version }, { config_version: initial.source_id }]) {
    binding = { ...initial, ...change };
    const ledger = (await get("/mcp/ledger")).json();
    assert.equal(ledger.status, "binding_changed");
    assert.deepEqual(ledger.binding, initial);
    assert.deepEqual(ledger.capabilities.tools, []);
    assert.equal((await post(base, { label: "Stale" })).statusCode, 409);
    assert.equal((await post(url + "/developer-token")).statusCode, 409);
    assert.equal((await rpc(first.token, "tools/list")).statusCode, 403);
    assert.equal((await call("ledger_status")).statusCode, 403);
  }
  binding = initial;
  head = "b".repeat(40);
  assert.equal(JSON.parse((await call("ledger_status")).json().result.content[0].text).head_sha, head);

  step = "revocation and in-flight reads";
  onQuery = async () => {
    const result = await post(url + "/developer-token/" + first.id + "/revoke");
    if (result.statusCode !== 200) invalid.push("revoke");
  };
  assert.equal((await call("ledger_accounts", { query: "sample" })).statusCode, 401);
  onQuery = undefined;
  assert.equal((await rpc(first.token, "tools/list")).statusCode, 401);
  const second = await issue();
  assert.equal((await post(url + "/revoke")).statusCode, 200);
  assert.equal((await rpc(second.token, "tools/list")).statusCode, 401);
  assert.equal((await post(url + "/developer-token")).statusCode, 404);
  const race = await create();
  onPreflight = async () => {
    if (!await connections.revokeMcpConnection(race, userId)) invalid.push("concurrent revocation");
  };
  assert.equal((await post(base + "/" + race + "/developer-token")).statusCode, 409);
  onPreflight = undefined;
  const third = await issue(other);
  assert.equal((await app.inject({ method: "DELETE", url: base + "/" + other, headers: browser })).statusCode, 200);
  assert.equal((await rpc(third.token, "tools/list", {}, other)).statusCode, 401);

  step = "local rebind races with browser create";
  const last = await create();
  const active = await issue(last);
  onPreflight = async () => {
    binding = { ...initial, branch: "new" };
    if (!(await configureStandaloneOwner("rebind", credentials)).ok) invalid.push("rebind");
  };
  assert.equal((await post(base, { label: "Old session" })).statusCode, 409);
  onPreflight = undefined;
  assert.equal((await get(base)).statusCode, 401);
  assert.equal((await rpc(active.token, "tools/list", {}, last)).statusCode, 401);
  binding = initial;
  assert((await configureStandaloneOwner("rebind", credentials)).ok);
  assert.equal((await rpc(active.token, "tools/list", {}, last)).statusCode, 401);
  for (const table of ["mcp_connections", "mcp_developer_tokens", "github_installations", "github_repositories"]) {
    assert.equal((await db.query(`SELECT 1 FROM ${table}`)).rowCount, 0);
  }
  // Receipt metadata survives a rebind. It can never become runnable again.
  assert.equal((await db.query(`SELECT 1 FROM mcp_proposals WHERE state IN ('active','queued','dispatching')
    OR encrypted_payload IS NOT NULL`)).rowCount, 0);
  assert.deepEqual(invalid, []);
  console.log("Standalone MCP owner, reads, browser approvals, publication receipts, revocation and rebind checks passed.");
} catch (error) {
  const kind = error instanceof Error ? error.name : "UnknownError";
  const line = error instanceof Error && /verify-standalone-mcp\.ts:(\d+)/.exec(error.stack ?? "")?.[1];
  throw new Error(`Standalone MCP failed at ${step} (${kind}, line ${line || "unknown"})`);
} finally {
  globalThis.fetch = originalFetch;
  await app.close();
  await closePool?.();
  try {
    if (created) await admin.query(`DROP DATABASE "${database}"`);
  } finally {
    await admin.end();
  }
}
