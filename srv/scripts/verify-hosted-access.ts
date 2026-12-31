/** Real hosted Core + disposable Git and PostgreSQL. All GitHub responses are synthetic. */
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import pg from "pg";

const { STANDALONE_TEST_ADMIN_URL: dbUrl, FIXTURE_HEAD: head, AGENT_CORE_URL: runtime } = process.env;
assert(dbUrl && new URL(dbUrl).hostname === "127.0.0.1" && runtime && /^http:\/\/127\.0\.0\.1:\d+$/.test(runtime));
assert(head && /^[0-9a-f]{40}$/.test(head));
const admin = new pg.Pool({ connectionString: dbUrl });
const database = "hosted_runtime_" + randomBytes(10).toString("hex");
const origin = "https://app.example.test";
const app = Fastify({ logger: false, disableRequestLogging: true });
const network = globalThis.fetch;
let close: (() => Promise<void>) | undefined;
let created = false;
const keyPath = join(tmpdir(), database + ".pem");
let keyCreated = false;
const webhookSecret = randomBytes(32).toString("hex");
let step = "bootstrap";
try {
  await admin.query('CREATE DATABASE "' + database + '"');
  created = true;
  const target = new URL(dbUrl);
  target.pathname = "/" + database;
  await writeFile(keyPath, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs8", format: "pem",
  }), { mode: 0o600, flag: "wx" });
  keyCreated = true;
  Object.assign(process.env, {
    GITHUB_APP_WEBHOOK_SECRET: webhookSecret,
    NODE_ENV: "test", BEANPILOT_STANDALONE: "0", BEANPILOT_DEMO: "0", BEANPILOT_PERSONAL_MODELS: "0",
    DATABASE_URL: target.toString(), FRONTEND_URL: origin, BETTER_AUTH_URL: origin,
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), GITHUB_APP_ID: "123", GITHUB_APP_PRIVATE_KEY_PATH: keyPath,
    OPENAI_API_KEY: "synthetic", BEANPILOT_BUILTIN_DOMAIN: "model.example.test",
    MCP_ENABLED: "true", MCP_PUBLIC_BASE_URL: origin + "/api/mcp", MCP_PROPOSAL_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
  });
  await (await import("../src/db/migrate.js")).migrateDatabase();
  const pool = await import("../src/db/pool.js");
  close = pool.closePool;
  const db = pool.getPool();
  const { auth } = await import("../src/lib/auth.js");
  const { acquireGitHubRepository, getMcpRepoToken, getWorkspaceSetupRepoWithLog } = await import("../src/services/github.js");
  const { currentHostedLedger } = await import("../src/db/hosted-ledger.js");
  const { resolveWorkspaceStorage } = await import("../src/services/workspace-storage.js");
  let owner = "existing";
  const user = () => "owner-" + owner;
  Object.assign(auth.api, { getSession: async () => ({ user: { id: user() }, session: { id: "session", userId: user() } }) });
  // This fixture uses real developer tokens. OAuth resource registration
  // has its own integration suite and does not issue any credentials here.
  Object.assign(auth.api, { adminCreateOAuthResource: async () => ({}) });
  let credentialInResponse = false;
  const containsCredential = /synthetic-installation-|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{80,}/;
  app.addHook("onSend", async (_request, reply, payload) => {
    if (containsCredential.test(JSON.stringify(reply.getHeaders())) ||
      ((typeof payload === "string" || Buffer.isBuffer(payload)) && containsCredential.test(String(payload)))) {
      credentialInResponse = true;
    }
    return payload;
  });
  await app.register((await import("../src/routes/cache-warmup.js")).default);
  await app.register((await import("../src/routes/onboarding.js")).default);
  await app.register((await import("../src/routes/mcp-proposals.js")).default);
  await app.register((await import("../src/routes/ledger-access.js")).default);
  await app.register((await import("../src/routes/mcp-connections.js")).default);
  await app.register((await import("../src/routes/model-selection.js")).default);
  await app.register((await import("../src/routes/github.js")).default);
  await app.register((await import("../src/routes/github-webhooks.js")).default);
  await app.ready();
  const csrf = randomBytes(32).toString("hex");
  const browser = { origin, cookie: "mcp_csrf=" + csrf, "x-csrf-token": csrf };
  const get = (url: string) => app.inject({ method: "GET", url, headers: browser });
  const post = (url: string, payload: object) => app.inject({ method: "POST", url, headers: browser, payload });
  const access = "/workspace/ledger/access";
  async function connect(scopes: string[]) {
    const expected = (await get("/mcp/ledger")).json().binding;
    const stale = await post("/mcp/connections", { label: "Fixture", expected_binding: { ...expected, config_version: "old" } });
    assert.equal(stale.statusCode, 409);
    const row = await post("/mcp/connections", { label: "Fixture", expected_binding: expected });
    step = "connection " + row.statusCode;
    assert.equal(row.statusCode, 201);
    assert.deepEqual(row.json().connection.binding, expected);
    const id = row.json().connection.id;
    const issued = await post("/mcp/connections/" + id + "/developer-token", { scopes });
    assert.equal(issued.statusCode, 201);
    const headers = { host: new URL(origin).host, accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25", authorization: "Bearer " + issued.json().token };
    return async (name?: string, args: object = {}) => {
      const result = await app.inject({ method: "POST", url: "/mcp/c/" + id, headers, payload: {
        jsonrpc: "2.0", id: 1, method: name ? "tools/call" : "tools/list",
        params: name ? { name, arguments: args } : {},
      } });
      step = "rpc " + (name || "list") + " " + result.statusCode;
      assert.equal(result.statusCode, 200);
      assert(!/synthetic-installation-|runtime_seal|canonical_action|mutation_plan/.test(result.body));
      const data = result.headers["content-type"]?.includes("text/event-stream")
        ? result.body.split("\n").find(line => line.startsWith("data: "))?.slice(6)
        : result.body;
      const parsed = JSON.parse(data ?? "");
      assert(!parsed.error && !parsed.result.isError);
      return name ? JSON.parse(parsed.result.content[0].text) : parsed.result.tools.map((tool: {name: string}) => tool.name);
    };
  }
  const repoId = () => owner === "existing" ? 919 : 920;
  const scope = () => ({ userId: user(), workspaceId: owner, requestId: "fixture-request" });
  const repo = () => "repository-" + owner;
  async function seed() {
    await db.query('INSERT INTO "user" (id,name,email) VALUES ($1,$1,$2)', [user(), owner + "@example.test"]);
    await db.query("INSERT INTO workspaces(id,name,integration_status) VALUES ($1,'Fixture','setting_up')", [owner]);
    await db.query("INSERT INTO workspace_members(id,user_id,workspace_id,role) VALUES ($1,$2,$1,'owner')", [owner, user()]);
    await db.query("INSERT INTO github_identities(id,user_id,github_user_id,login) VALUES ($1,$2,21,'reader')", [owner, user()]);
    await db.query(`INSERT INTO github_installations(id, workspace_id, installation_id, github_account_id, target_type, status,
      permissions, authorized_github_user_id, user_permission, last_check_status, last_checked_at)
      VALUES ($1,$1,33,22,'Organization','active','{"contents":"write"}',21,'write','healthy',now())`, [owner]);
    await db.query(`INSERT INTO github_repositories(id,installation_id,workspace_id,repo_id,full_name,owner,enabled_status,default_branch)
      VALUES ($1,$2,$2,$3,$4,'fixture','enabled','books')`, [repo(), owner, repoId(), "fixture/" + owner]);
    await db.query("INSERT INTO workspace_ledger_configs(workspace_id,repository_id,setup_status) VALUES ($1,$2,'active')", [owner, repo()]);
  }
  let permission = "write";
  let installation = "write";
  let wrong = "";
  let chat = 0;
  let warmups = 0;
  let branchStatus = 200;
  let health = 0;
  const minted = new Map<string, string>();
  const count = (level: string) => Array.from(minted.values()).filter(item => item === level).length;
  const forwarded: string[] = [];
  let violation = false;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin === runtime) {
      if (url.pathname === "/agent/v1/capabilities") return network(input, init);
      const body = JSON.parse(String(init?.body));
      const level = minted.get(body.repo?.token);
      if (url.pathname === "/agent/v1/builtin/chat") {
        if (body.builtin_domain !== "api.openai.com") violation = true;
        chat++;
        if (level !== "read" || body.ledger?.management_id !== null) violation = true;
        const snapshot = { type: "history_snapshot", run_id: body.agent_run_id,
          messages: [{ role: "user", content: body.query }, { role: "assistant", content: "ok" }] };
        return new Response("data: " + JSON.stringify(snapshot) + "\n\ndata: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } });
      }
      if (url.pathname === "/agent/cache/warm") {
        if (level !== "read" || body.ledger?.management_id !== null) violation = true;
        warmups++;
      }
      const publishing = body.approved_digest || body.operation === "apply_sealed_plan";
      if (!level || level === "metadata" || (level === "write" && !publishing)) violation = true;
      if (level) forwarded.push(level);
      return network(input, init);
    }
    if (url.origin !== "https://api.github.com") {
      violation = true;
      throw new Error("Unplanned external request");
    }
    if (url.pathname === "/repos/fixture/" + owner + "/branches/books") {
      const credential = new Headers(init?.headers).get("authorization")?.slice(7) ?? "";
      if (minted.get(credential) !== "read") violation = true;
      return Response.json({ name: "books" }, { status: branchStatus });
    }
    if (url.pathname === "/app/installations/33") {
      health++;
      return Response.json({ id: 33, account: { id: 22, login: "fixture" }, target_type: "Organization",
        repository_selection: "selected", permissions: { contents: installation } });
    }
    if (url.pathname === "/app/installations/33/access_tokens") {
      const { permissions, repository_ids: ids } = JSON.parse(String(init?.body));
      const level = permissions.contents ?? "metadata";
      if (level === "metadata" ? ids || permissions.metadata !== "read" : ids?.length !== 1 || ids[0] !== repoId()) violation = true;
      const token = "synthetic-installation-" + randomBytes(24).toString("hex");
      minted.set(token, level);
      const ttl = wrong === "expired" ? -1 : wrong === "long" ? 3601 : 3600;
      return Response.json({ token, expires_at: wrong === "missing" ? undefined : wrong === "invalid" ? "not-a-date" : new Date(Date.now() + ttl * 1000).toISOString(),
        permissions: wrong === "elevated" ? { contents: "write" } : wrong === "extra" ? { ...permissions, issues: "write" } : permissions,
        repositories: wrong === "multiple" ? [{ id: repoId() }, { id: 1 }] : [{ id: wrong === "wrong" ? 2 : repoId() }] });
    }
    if (url.pathname === "/installation/repositories") {
      return Response.json({ repositories: [{ id: repoId(), full_name: "fixture/" + owner, owner: { login: "fixture" },
        private: true, default_branch: "books" }] });
    }
    if (url.pathname.endsWith("/collaborators/reader/permission")) return Response.json({ user: { id: 21 }, permission });
    violation = true;
    throw new Error("Unexpected GitHub request");
  };

  await seed();
  step = "reject unexpected scope, permissions and expiry";
  for (wrong of ["expired", "long", "missing", "invalid", "elevated", "extra", "multiple", "wrong"]) {
    const before = count("read");
    assert.equal(await getWorkspaceSetupRepoWithLog(owner, user(), scope()), null);
    assert.equal(count("read"), before + 1);
    assert.equal(count("write"), 0);
    assert.equal(forwarded.length, 0);
  }
  wrong = "";
  minted.clear();
  step = "connect native";
  const status = "/onboarding/status";
  const entry = "data/main.beancount";
  assert.equal((await get(status)).json().workspace.integration_status, "setting_up");
  const source = (await get(status)).json().access_id;
  assert.equal((await post("/onboarding/discover", { access_id: "a".repeat(64) })).statusCode, 409);
  const discovery = await post("/onboarding/discover", { access_id: source });
  assert.equal(discovery.json().head_sha, head);
  const ready = await post("/onboarding/entry", { access_id: source, entry_path: entry, expected_head_sha: head });
  assert.equal(ready.statusCode, 200);
  assert.equal(ready.json().ready, true);
  assert.equal(ready.json().ledger_config.sidecar_main_path, null);
  assert.equal(ready.json().welcome_conversation, null);
  assert.equal(count("read"), 1);
  assert.equal(health, 0);
  assert.equal(count("write"), 0);
  const native = await currentHostedLedger(scope());
  assert(native && !native.ledger.management_id);
  const binding = (await get("/mcp/ledger")).json();
  assert.equal(binding.status, "ready");
  assert.equal((await get("/mcp/connections")).json().guide_binding, null);
  assert.deepEqual(binding.capabilities.scopes, ["ledger:read"]);
  for (let i = 0; i < 3; i++) {
    assert.equal((await get(status)).json().welcome_conversation, null);
    assert.equal((await get(access)).json().management_enabled, false);
    assert.equal((await get(access)).json().head_sha, head);
  }
  assert.equal((await db.query("SELECT 1 FROM conversations")).rowCount, 0);
  assert.equal(chat, 0);
  assert.equal(health, 0);
  step = "read reuse and CSRF";
  const prior = count("read");
  const reads = await Promise.all(Array.from({ length: 10 }, () => acquireGitHubRepository(repo(), scope())));
  assert(reads.every(r => r?.token && r.token === reads[0]?.token));
  assert.equal(count("read"), prior + 1);
  assert.equal((await app.inject({ method: "POST", url: access, headers: { origin }, payload: { action: "preview" } })).statusCode, 403);
  const checked = await post(access, { action: "check" });
  assert.equal(checked.json().validation, "CLEAN");
  assert.equal(checked.json().head_sha, head);
  assert.equal((await get(access)).json().checked_at, checked.json().checked_at);
  step = "explicit read-only warmup and cooldown";
  assert.equal((await post("/agent/cache/warmup", {})).json().status, "accepted");
  assert(["cooldown", "already_running"].includes((await post("/agent/cache/warmup", {})).json().status));
  assert.equal(warmups, 1);
  assert.equal(violation, false);
  assert.equal(chat, 0);
  step = "branch lookup errors and denied credential eviction";
  const branchProbe = () => post("/mcp/connections", { label: "Probe", expected_binding: binding.binding });
  branchStatus = 404;
  assert.equal((await branchProbe()).statusCode, 400);
  const mintCount = count("read");
  branchStatus = 503;
  assert.equal((await branchProbe()).statusCode, 503);
  branchStatus = 401;
  assert.equal((await branchProbe()).json().code, "REPO_AUTH_FAILED");
  assert.equal(count("read"), mintCount);
  branchStatus = 403;
  assert.equal((await branchProbe()).json().code, "REPO_AUTH_FAILED");
  assert.equal(count("read"), mintCount + 1);
  branchStatus = 200;
  step = "native hosted MCP";
  const nativeClient = await connect(["ledger:read"]);
  assert.equal(count("read"), mintCount + 2);
  assert(!(await nativeClient()).includes("prepare_change_set"));
  assert.equal((await nativeClient("ledger_status")).head_sha, head);
  assert.equal((await nativeClient("ledger_query", { bql: "SELECT count(*) AS n FROM #transactions" })).status, "ok");
  assert.equal(count("write"), 0);
  step = "confirm model";
  assert.equal((await post("/onboarding/welcome", { confirm: true, recipient: "unknown" })).statusCode, 409);
  assert.equal(chat, 0);
  const model = (await get("/models")).json();
  assert(model.walkthrough);
  const recipient = { confirm: true, recipient: model.selected.id, access_id: checked.json().access_id };
  assert.equal((await post("/onboarding/welcome", { ...recipient, access_id: source })).statusCode, 409);
  assert.equal(chat, 0);
  const welcomes = await Promise.all([post("/onboarding/welcome", recipient), post("/onboarding/welcome", recipient)]);
  const ids = welcomes.map(result => result.json().welcome_conversation?.id);
  assert(ids[0] && ids[0] === ids[1]);
  for (let i = 0; i < 60 && !chat; i++) await delay(25);
  assert.equal(chat, 1);
  assert.equal((await db.query("SELECT 1 FROM conversations")).rowCount, 1);
  step = "stale and altered previews";
  const accessId = async () => (await get(access)).json().access_id;
  const preview = async () => (await post(access, { action: "preview", access_id: await accessId() })).json();
  assert.equal((await post(access, { action: "preview", access_id: source })).statusCode, 409);
  const first = await preview();
  assert.equal(first.kind, "install");
  assert.equal(first.repository, "fixture/existing");
  assert.equal(first.head_sha, head);
  assert.equal((await post(access, { action: "confirm", preview_id: first.preview_id, entry_path: "other.bean" })).statusCode, 400);
  const second = await preview();
  assert.equal((await post(access, { action: "confirm", preview_id: first.preview_id })).statusCode, 409);
  assert.equal(count("write"), 0);
  step = "one approved installation";
  const confirm = { action: "confirm", preview_id: second.preview_id };
  const applied = await post(access, confirm);
  assert.equal(applied.statusCode, 200);
  assert.equal(applied.json().status, "success");
  assert.notEqual(applied.json().head_sha, head);
  assert.equal((await post(access, confirm)).statusCode, 409);
  assert.equal(count("write"), 1);
  const managedAccess = (await get(access)).json();
  const managedConnection = (await get("/mcp/connections")).json();
  assert.equal(managedAccess.management_enabled, true);
  assert.deepEqual((await get("/mcp/ledger")).json().binding, binding.binding);
  assert.match(managedAccess.guide_binding, /^[0-9a-f]{64}$/);
  assert.equal(managedAccess.guide_binding, managedConnection.guide_binding);
  for (const health of ["unchecked", "unavailable", "healthy"]) {
    await db.query(`UPDATE github_installations SET last_check_status=$2,
      last_checked_at=now()-interval '6 minutes' WHERE id=$1`, [owner, health]);
    const connections = await get("/mcp/connections");
    assert.equal(connections.statusCode, 200);
    assert.equal(connections.json().guide_binding, null);
  }
  await db.query("UPDATE github_installations SET last_checked_at=now() WHERE id=$1", [owner]);
  const active = await currentHostedLedger(scope());
  assert(active && active.ledger.management_id && native.bindingId === active.bindingId);
  const { requireOwnerWorkspace } = await import("../src/db/workspaces.js");
  const storage = await resolveWorkspaceStorage(await requireOwnerWorkspace(user()), scope());
  const action = { execution_spec: { runtime_binding: { management_id: active.ledger.management_id } } };
  assert(storage);
  assert.equal((await storage.acquireRepository())?.branch, "books");
  assert.equal(await storage.acquireRepository({}), null);
  assert.equal(count("write"), 1);
  assert(!(await nativeClient()).includes("prepare_change_set"));
  step = "hosted review blocked across a management change";
  const client = await connect(["ledger:read", "ledger:propose"]);
  const change = (sha: string) => ({
    expected_head_sha: sha, operations: [{ op: "insert", directive: "2025-03-01 open Assets:Review EUR" }],
  });
  const held = await client("prepare_change_set", change(applied.json().head_sha));
  const heldPath = "/mcp/proposals/" + held.proposal.id;
  assert.equal((await get(heldPath)).json().proposal.status, "active");
  assert.equal(count("write"), 1);
  step = "dedicated write credentials";
  const publication = { purpose: "ledger" as const, version: active.managementVersion };
  const tokenScope = { ...scope(), installationId: 33, repositoryId: repoId(), publication };
  const a = await getMcpRepoToken(tokenScope);
  const b = await getMcpRepoToken(tokenScope);
  assert(a && b && a !== b);
  assert.equal(count("write"), 3);
  step = "disabled, then adopt without writes";
  assert.equal((await post(access, { action: "disable", access_id: recipient.access_id })).statusCode, 409);
  assert.equal((await post(access, { action: "disable", access_id: await accessId() })).statusCode, 200);
  assert.equal(await storage.acquireRepository(action), null);
  assert.equal((await get(heldPath)).statusCode, 409);
  assert.equal((await get(access)).json().management_enabled, false);
  assert.equal((await get(access)).json().guide_binding, null);
  assert.equal((await get("/mcp/connections")).json().guide_binding, null);
  assert.equal((await currentHostedLedger(scope()))?.bindingId, native.bindingId);
  const adopt = await preview();
  assert.equal(adopt.kind, "adopt");
  const adopted = await post(access, { action: "confirm", preview_id: adopt.preview_id });
  assert.equal(adopted.json().head_sha, applied.json().head_sha);
  const adoptedConnection = (await get("/mcp/connections")).json();
  assert.deepEqual((await get("/mcp/ledger")).json().binding, binding.binding);
  assert.match(adoptedConnection.guide_binding, /^[a-f0-9]{64}$/);
  assert.notEqual(adoptedConnection.guide_binding, managedConnection.guide_binding);
  assert.equal((await get(heldPath)).statusCode, 409);
  assert.equal((await post(heldPath + "/approve", {})).statusCode, 409);
  await assert.rejects(getMcpRepoToken(tokenScope));
  assert.equal(count("write"), 3);
  step = "actor downgrade before publication";
  permission = "read";
  const next = await currentHostedLedger(scope());
  assert(next?.ledger.management_id);
  await assert.rejects(getMcpRepoToken({ ...tokenScope, publication: { ...publication, version: next.managementVersion } }));
  assert.equal((await get(access)).json().write_access, "read");
  assert.equal((await post(access, { action: "preview", access_id: await accessId() })).statusCode, 409);
  assert((await acquireGitHubRepository(repo(), scope()))?.token);
  permission = "write";
  installation = "read";
  const restricted = (await post(access, { action: "check" })).json();
  assert.equal(restricted.installation_access, "read");
  assert.equal(restricted.management_enabled, false);
  assert.equal(restricted.head_sha, applied.json().head_sha);
  assert.equal(count("write"), 3);
  assert.equal(forwarded.filter(level => level === "write").length, 1);
  step = "empty origin";
  owner = "new";
  installation = "write";
  await seed();
  const targetId = (await get(status)).json().access_id;
  assert.equal((await post("/onboarding/discover", { access_id: targetId })).json().discovery_status, "clean_repo");
  const setup = { operation: "initialize_ledger", ledger_title: "Synthetic" };
  assert.equal((await post("/onboarding/setup/preview", { ...setup, access_id: source })).statusCode, 409);
  assert.equal((await post("/onboarding/setup/preview", { ...setup, access_id: targetId,
    sidecar_main_path: "data/agent_inc/main.beancount" })).statusCode, 400);
  const explicit = await post("/onboarding/setup/preview", { ...setup, access_id: targetId, operating_currency: "EUR" });
  assert.equal(explicit.statusCode, 200);
  assert(explicit.json().initial_files[entry].includes('option "operating_currency" "EUR"'));
  const old = { preview_id: explicit.json().preview_id };
  await db.query("UPDATE ledger_setup_attempts SET preview_result=preview_result || $2 WHERE workspace_id=$1",
    [owner, { sidecar_main_path: "data/agent_inc/main.beancount", sidecar_write_dir: "data/agent_inc" }]);
  assert.equal((await post("/onboarding/setup/confirm", old)).statusCode, 409);
  const expired = await post("/onboarding/setup/preview", { ...setup, access_id: targetId });
  await db.query("UPDATE workspaces SET management_preview_expires_at=now()-interval '1 minute' WHERE id=$1", [owner]);
  assert.equal((await post("/onboarding/setup/confirm", { preview_id: expired.json().preview_id })).statusCode, 409);
  step = "initialization denied on actor downgrade";
  const denied = await post("/onboarding/setup/preview", { ...setup, access_id: targetId });
  permission = "read";
  const blocked = { preview_id: denied.json().preview_id };
  assert.equal((await post("/onboarding/setup/confirm", blocked)).statusCode, 403);
  assert.equal((await post("/onboarding/setup/confirm", blocked)).statusCode, 409);
  assert.equal(count("write"), 3);
  // Restoring rights changes the access version. Verify the grant before
  // obtaining a fresh preview, just as a user would after a downgrade.
  const restrictedSetup = (await get(status)).json();
  assert.equal(restrictedSetup.repository.user_permission, "read");
  permission = "write";
  assert.equal((await post("/github/recheck", {})).statusCode, 200);
  const grantedSetup = (await get(status)).json();
  assert.equal(grantedSetup.repository.user_permission, "write");
  assert.notEqual(grantedSetup.access_id, restrictedSetup.access_id);
  step = "approve one entry without granting management";
  const initial = await post("/onboarding/setup/preview", { ...setup, access_id: grantedSetup.access_id });
  assert.equal(initial.json().repository, "fixture/new");
  assert.equal(initial.statusCode, 200);
  assert.deepEqual(initial.json().initial_files, { [entry]: 'option "title" "Synthetic"\n' });
  assert.deepEqual(initial.json().changes, [{ action: "create", path: entry }]);
  assert.equal(initial.json().setup_attempt.preview_result.initial_files, undefined);
  assert.equal(initial.json().operating_currency, null);
  assert.equal((await post("/onboarding/setup/confirm", old)).statusCode, 409);
  assert.equal(count("write"), 3);
  const finish = { preview_id: initial.json().preview_id };
  assert.equal((await post("/onboarding/setup/confirm", { ...finish, entry_path: "other" })).statusCode, 409);
  const initialized = await post("/onboarding/setup/confirm", finish);
  assert.equal(initialized.statusCode, 200);
  assert.equal(initialized.json().ready, true);
  assert.equal((await get(access)).json().management_enabled, false);
  const config = (await get(status)).json().ledger_config;
  assert.equal(config.sidecar_main_path, null);
  assert.equal(config.sidecar_write_dir, null);
  assert.equal(config.validated_head_sha, initialized.json().head_sha);
  const initialLedger = await currentHostedLedger(scope());
  assert(initialLedger && initialLedger.ledger.management_id === null);
  const initialStorage = await resolveWorkspaceStorage(await requireOwnerWorkspace(user()), scope());
  assert(initialStorage);
  assert.equal(await initialStorage.acquireRepository(action), null);
  assert.deepEqual((await get("/mcp/ledger")).json().capabilities.scopes, ["ledger:read"]);
  assert.equal((await post("/onboarding/setup/confirm", finish)).statusCode, 409);
  assert.equal(count("write"), 4);
  assert.equal(chat, 1);
  assert.equal(violation, false);
  assert.equal(forwarded.filter(level => level === "write").length, 2);
  step = "install management separately after initialization";
  const layout = await preview();
  assert.equal(layout.kind, "install");
  assert.equal(layout.head_sha, initialized.json().head_sha);
  assert.equal(count("write"), 4);
  const install = await post(access, { action: "confirm", preview_id: layout.preview_id });
  assert.equal(install.statusCode, 200);
  assert.notEqual(install.json().head_sha, initialized.json().head_sha);
  assert.equal((await get(access)).json().management_enabled, true);
  assert.equal(count("write"), 5);
  step = "hosted publication uses one fresh write token after browser approval";
  const writer = await connect(["ledger:read", "ledger:propose"]);
  const pin = change(install.json().head_sha);
  assert.equal((await writer("ledger_simulate", pin)).validation.status, "validated");
  const discard = await writer("prepare_change_set", pin);
  const discardPath = "/mcp/proposals/" + discard.proposal.id;
  const beforeDiscard = (await get(discardPath)).json().proposal;
  const rejected = (await post(discardPath + "/reject", {})).json().proposal;
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.review, null);
  assert.match(rejected.review_revision, /^[a-f0-9]{64}$/);
  assert.equal(rejected.review_revision, beforeDiscard.review_revision);
  const pending = await writer("prepare_change_set", pin);
  const review = "/mcp/proposals/" + pending.proposal.id;
  const activeReview = (await get(review)).json().proposal;
  assert.equal(activeReview.status, "active");
  assert.match(activeReview.review_revision, /^[a-f0-9]{64}$/);
  assert.equal(count("write"), 5);
  const approval = { idempotency_key: randomBytes(16).toString("hex") };
  const publish = await post(review + "/approve", approval);
  assert.equal(publish.statusCode, 200);
  assert.equal(publish.json().operation.receipt.status, "published");
  assert.equal(publish.json().proposal.review_revision, activeReview.review_revision);
  assert.equal((await post(review + "/approve", approval)).json().operation.id, publish.json().operation.id);
  assert.equal(count("write"), 6);
  assert.equal(forwarded.filter(level => level === "write").length, 4);
  assert.equal((await get(review)).json().proposal.review, null);
  assert.equal((await get(review)).json().proposal.review_revision, activeReview.review_revision);
  await db.query("UPDATE workspaces SET management_version=replace(gen_random_uuid()::text,'-','') WHERE id=$1", [owner]);
  assert.equal((await get(discardPath)).json().proposal.review_revision, null);
  const changedGrant = (await get(review)).json().proposal;
  assert.equal(changedGrant.status, "succeeded");
  assert.equal(changedGrant.review, null);
  assert.equal(changedGrant.review_revision, null);
  const after = await post(access, { action: "check" });
  assert.equal(after.json().head_sha, publish.json().operation.receipt.commit_sha);
  assert.equal((await get(access)).json().head_sha, after.json().head_sha);
  assert.equal(violation, false);
  step = "historical installation notifications cannot revoke the current selection";
  const { processGitHubWebhook } = await import("../src/services/github-webhooks.js");
  await db.query("INSERT INTO github_installations(id, workspace_id, installation_id, status) VALUES ('old', 'new', 99, 'active')");
  const notify = (id: number) => processGitHubWebhook({ event: "installation", action: "deleted",
    deliveryId: randomBytes(16).toString("hex"), payload: { installation: { id } } });
  assert.equal((await notify(99)).processed, false);
  assert((await currentHostedLedger(scope()))?.ledger.management_id);
  step = "signed user revocation without uninstall";
  const mintedBefore = minted.size;
  const authEvent = async (id: number, valid = true) => {
    const payload = JSON.stringify({ action: "revoked", sender: { id } });
    return app.inject({ method: "POST", url: "/webhooks/github", payload, headers: {
      "content-type": "application/json", "x-github-event": "github_app_authorization",
      "x-github-delivery": randomBytes(16).toString("hex"),
      "x-hub-signature-256": "sha256=" + createHmac("sha256", valid ? webhookSecret : "wrong").update(payload).digest("hex"),
    } });
  };
  assert.equal((await authEvent(21, false)).statusCode, 401);
  assert.equal((await authEvent(22)).statusCode, 202);
  assert((await currentHostedLedger(scope()))?.ledger.management_id);
  // A rotation holding the same connection row must not roll back revocation.
  const blocker = await db.connect();
  let revocation;
  try {
    await blocker.query("BEGIN");
    assert((await blocker.query("SELECT 1 FROM mcp_connections WHERE status='active' FOR UPDATE")).rowCount);
    revocation = authEvent(21).then(response => response.statusCode);
    await delay(80);
    await blocker.query("COMMIT");
  } finally { await blocker.query("ROLLBACK"); blocker.release(); }
  assert.equal(await revocation, 202);
  assert.equal(await currentHostedLedger(scope()), null);
  assert.equal(await acquireGitHubRepository(repo(), scope()), null);
  assert.equal((await post(access, { action: "check" })).statusCode, 409);
  assert.equal(minted.size, mintedBefore);
  assert.equal((await db.query("SELECT 1 FROM workspaces WHERE management_enabled OR integration_status <> 'revoked'")).rowCount, 0);
  assert.equal((await db.query("SELECT 1 FROM github_installations WHERE installation_id=33 AND status='active' AND authorized_github_user_id IS NULL")).rowCount, 2);
  step = "organization uninstall invalidates all owners";
  assert.equal((await notify(33)).processed, true);
  assert.equal((await db.query("SELECT 1 FROM github_installations WHERE installation_id=33 AND status='deleted'")).rowCount, 2);
  assert.equal((await db.query("SELECT 1 FROM workspace_activity WHERE outcome='app_removed'")).rowCount, 2);
  step = "credentials absent from browser responses and persistent tables";
  assert.equal(credentialInResponse, false);
  const tables = await db.query("SELECT quote_ident(tablename) AS name FROM pg_tables WHERE schemaname='public'");
  for (const { name } of tables.rows) {
    assert.equal((await db.query(`SELECT 1 FROM public.${name} t WHERE to_json(t)::text ~ $1 LIMIT 1`, [containsCredential.source])).rowCount, 0);
  }
  console.log("Hosted read-first access passed: scoped tokens, cached reads, explicit tour, install, adoption, downgrade and empty Git.");
} catch (error) {
  const line = error instanceof Error ? /verify-hosted-access\.ts:(\d+)/.exec(error.stack ?? "")?.[1] : null;
  console.error("Hosted fixture failed", { step, line });
  process.exitCode = 1;
} finally {
  globalThis.fetch = network;
  if (keyCreated) await unlink(keyPath);
  await app.close();
  await close?.();
  if (created) await admin.query('DROP DATABASE "' + database + '" WITH (FORCE)');
  await admin.end();
}
