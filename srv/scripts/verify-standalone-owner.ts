/** Exercise real Better Auth and Drizzle with only a synthetic private runtime. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import Fastify from "fastify";
import pg from "pg";
import { queryDetail } from "./tool-detail-fixture.js";

const adminUrl = process.env.STANDALONE_TEST_ADMIN_URL;
if (!adminUrl) throw new Error("STANDALONE_TEST_ADMIN_URL required. Refusing the application database.");
const admin = new pg.Pool({ connectionString: adminUrl });
const database = `standalone_owner_${process.pid}_${randomBytes(6).toString("hex")}`;
const origin = "https://owner.example.test";
const runtime = "http://runtime.invalid";
const app = Fastify({ logger: false });
const originalFetch = globalThis.fetch;
let closePool: (() => Promise<void>) | undefined;
let created = false;
let step = "create isolated database";
try {
  await admin.query(`CREATE DATABASE "${database}"`);
  created = true;
  const target = new URL(adminUrl);
  target.pathname = "/" + database;
  Object.assign(process.env, {
    NODE_ENV: "development", BEANPILOT_STANDALONE: "1", BEANPILOT_DEMO: "0",
    DATABASE_URL: target.toString(), FRONTEND_URL: origin, BETTER_AUTH_URL: origin,
    AGENT_CORE_URL: runtime, SITE_URL: "https://site.example.test",
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), LEDGER_RUNTIME_SECRET: randomBytes(32).toString("hex"),
    ALLOW_OPEN_REGISTRATION: "true", ENABLE_LOCAL_ADMIN_PANEL: "true", MCP_ENABLED: "true",
    RATE_LIMIT_CACHE_WARMUP_MAX: "100", RATE_LIMIT_AUTH_MAX: "100",
  });
  const { migrateDatabase } = await import("../src/db/migrate.js");
  const pool = await import("../src/db/pool.js");
  closePool = pool.closePool;
  await migrateDatabase();
  const db = pool.getPool();
  const { config, validateConfig } = await import("../src/config.js");
  const { configureStandaloneOwner, getStandaloneOwner, verifyDeploymentDatabase } = await import("../src/db/standalone.js");
  const { ensureDefaultWorkspace, requireOwnerWorkspace } = await import("../src/db/workspaces.js");
  const { seedDevelopmentDatabase } = await import("../src/db/seed.js");
  const { resolveWorkspaceStorage } = await import("../src/services/workspace-storage.js");
  const { registerBrowserOrigins } = await import("../src/lib/cors-origins.js");
  const { default: authRoutes } = await import("../src/routes/auth.js");
  const { default: appRoutes } = await import("../src/routes/app.js");
  const { auth } = await import("../src/lib/auth.js");
  const { hashPassword } = await import("better-auth/crypto");
  validateConfig(app.log);
  assert(!config.allowOpenRegistration && !config.enableLocalAdminPanel && config.mcpEnabled && !config.mcpOAuthEnabled);
  await verifyDeploymentDatabase();
  await seedDevelopmentDatabase();
  // Even an empty account database cannot be used for a guest trial.
  Object.assign(config, { standalone: false, demo: true });
  await assert.rejects(verifyDeploymentDatabase(), /deployment mode/);
  Object.assign(config, { demo: false });
  await verifyDeploymentDatabase();
  const originalEnv = process.env.NODE_ENV;
  const originalPassword = process.env.BEANPILOT_DEV_SEED_PASSWORD;
  try {
    process.env.NODE_ENV = "development";
    delete process.env.BEANPILOT_DEV_SEED_PASSWORD;
    await seedDevelopmentDatabase();
    process.env.BEANPILOT_DEV_SEED_PASSWORD = "short";
    await assert.rejects(seedDevelopmentDatabase(), /Invalid development seed settings/);
    process.env.NODE_ENV = "production";
    process.env.BEANPILOT_DEV_SEED_PASSWORD = randomBytes(16).toString("hex");
    await seedDevelopmentDatabase();
  } finally {
    Object.assign(config, { standalone: true });
    if (originalEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalEnv;
    if (originalPassword === undefined) delete process.env.BEANPILOT_DEV_SEED_PASSWORD;
    else process.env.BEANPILOT_DEV_SEED_PASSWORD = originalPassword;
  }
  assert.equal((await db.query('SELECT 1 FROM "user"')).rowCount, 0);
  await registerBrowserOrigins(app, config);
  await app.register(authRoutes);
  await app.register(appRoutes);
  await app.register((await import("../src/routes/pending-actions.js")).default);

  step = "uninitialized and wrong deployment";
  const headers = { origin, host: new URL(origin).host, "x-request-id": "owner-check-001" };
  const workspaceUrl = "/app/standalone-workspace";
  const read = (url: string, cookie = "") => app.inject({ method: "GET", url, headers: { ...headers, cookie } });
  const signIn = (payload: { email: string; password: string }) =>
    app.inject({ method: "POST", url: "/api/auth/sign-in/email", headers, payload });
  const locale = (cookie: string) =>
    app.inject({ method: "PATCH", url: "/user/locale", headers: { ...headers, cookie }, payload: { locale: "zh-CN" } });
  assert.deepEqual((await read("/app/mode")).json(), { mode: "standalone", initialized: false });
  assert.equal((await read("/app/capabilities")).statusCode, 401);
  assert.deepEqual((await read("/app/origins")).json(), { appOrigin: origin, siteOrigin: null });
  assert.deepEqual((await read("/api/auth/registration-status")).json(), { openRegistration: false });
  assert.equal((await read(workspaceUrl)).statusCode, 401);
  for (const path of ["sign-up/email", "request-password-reset", "reset-password", "change-email", "oauth2/token", "admin/create-user"]) {
    assert.equal((await app.inject({ method: "POST", url: "/api/auth/" + path, headers, payload: {} })).statusCode, 404);
  }
  await db.query("INSERT INTO workspaces(id,name) VALUES ('hosted','Legacy')");
  await assert.rejects(verifyDeploymentDatabase(), /deployment mode/);
  await db.query("DELETE FROM workspaces WHERE id='hosted'");
  const binding = { source_id: "sha256:" + "1".repeat(64), branch: "main", config_version: "sha256:" + "2".repeat(64) };
  const clean = { status: "ok", binding, preflight: { status: "CLEAN" }, capabilities: ["preflight", "ledger_status"] };
  const failure = (code: string) => ({ status: "error", error: { code, message: "sensitive-fixture" } });
  let response = Response.json(failure("UNAUTHORIZED"), { status: 401 });
  const calls: { body: Record<string, unknown>; authenticated: boolean }[] = [];
  globalThis.fetch = async (url, options) => {
    const request = JSON.parse(String(options?.body));
    const sent = new Headers(options?.headers);
    calls.push({ body: request, authenticated: String(url) === runtime + "/ledger/v1/execute"
      && options?.method === "POST" && options.redirect === "error"
      && sent.get("x-agent-core-secret") === config.ledgerRuntimeSecret && sent.get("x-request-id") === request.request_id });
    return response.clone();
  };
  const inputs = ["owner-a", "owner-b"].map(name => ({
    email: name + "@example.test", password: randomBytes(18).toString("hex"),
  }));
  assert.equal((await configureStandaloneOwner("init", inputs[0])).code, "runtime_unavailable");
  response = Response.json({ ...clean, binding: { ...binding, config_version: "bad" } });
  assert(!(await configureStandaloneOwner("init", inputs[0])).ok);
  assert.equal((await db.query('SELECT 1 FROM "user"')).rowCount, 0);

  step = "concurrent initialization and restart";
  response = Response.json({ ...failure("LEDGER_SETUP_REQUIRED"), binding });
  const results = await Promise.all(inputs.map(input => configureStandaloneOwner("init", input)));
  assert.deepEqual(results.map(value => value.code).sort(), ["owner_already_initialized", "sidecar_missing"]);
  const credentials = inputs[results.findIndex(result => result.ok)];
  const owner = await getStandaloneOwner();
  assert(owner);
  assert.equal(owner.workspace.storageKind, "standalone");
  assert.deepEqual(owner.binding, binding);
  assert.equal((await configureStandaloneOwner("init", credentials)).code, "owner_already_initialized");
  await migrateDatabase();
  await verifyDeploymentDatabase();
  await seedDevelopmentDatabase();
  assert.deepEqual(await getStandaloneOwner(), owner);
  for (const table of ['"user"', "account", "workspaces", "workspace_members", "standalone_bindings"]) {
    assert.equal((await db.query(`SELECT 1 FROM ${table}`)).rowCount, 1);
  }
  for (const table of ["github_installations", "github_repositories", "workspace_ledger_configs", "ledger_setup_attempts"]) {
    assert.equal((await db.query(`SELECT 1 FROM ${table}`)).rowCount, 0);
  }
  await assert.rejects(db.query("INSERT INTO workspaces(id,name,storage_kind) VALUES ('second','Other','standalone')"), { code: "23505" });
  await assert.rejects(db.query("UPDATE workspaces SET storage_kind='github'"), { code: "23503" });
  await assert.rejects(db.query("DELETE FROM workspace_members"), { code: "23503" });
  await assert.rejects(db.query("UPDATE standalone_bindings SET owner_user_id='wrong'"), { code: "23503" });
  for (const kind of ["github", "ephemeral"]) {
    await db.query("INSERT INTO workspaces(id,name,storage_kind) VALUES ('stray','Fixture',$1)", [kind]);
    await assert.rejects(verifyDeploymentDatabase(), /deployment mode/);
    await assert.rejects(configureStandaloneOwner("rebind", credentials), /deployment mode/);
    await db.query("DELETE FROM workspaces WHERE id='stray'");
  }
  await verifyDeploymentDatabase();
  Object.assign(config, { standalone: false });
  await assert.rejects(verifyDeploymentDatabase(), /deployment mode/);
  await assert.rejects(configureStandaloneOwner("init", credentials), /Standalone mode/);
  await assert.rejects(ensureDefaultWorkspace(owner.userId, "", "", "standalone"));
  Object.assign(config, { standalone: true });
  await assert.rejects(ensureDefaultWorkspace("other", "", "", "ephemeral"));
  const workspace = await requireOwnerWorkspace(owner.userId);
  assert.equal(workspace.id, owner.workspace.id);
  assert.equal(await resolveWorkspaceStorage(workspace, { userId: owner.userId }), null);
  assert.equal(await resolveWorkspaceStorage({ ...workspace, storage_kind: "github", integration_status: "ready" },
    { userId: owner.userId }), null);
  assert(calls.every(({ body }) => body.operation === "identify_binding" && !("binding" in body)));
  assert.deepEqual((await read("/app/mode")).json(), { mode: "standalone", initialized: true });

  step = "owner browser session and readiness";
  const beforeLogin = calls.length;
  const login = await signIn(credentials);
  assert.equal(login.statusCode, 200);
  const cookie = login.cookies.map(item => item.name + "=" + item.value).join("; ");
  assert(cookie);
  assert.equal((await read("/api/auth/get-session", cookie)).json().user.id, owner.userId);
  const capabilities = await read("/app/capabilities", cookie);
  assert.equal(capabilities.statusCode, 200);
  assert.equal(capabilities.headers["cache-control"], "no-store");
  assert.deepEqual(capabilities.json(), {
    hasBuiltinModel: false, canApprove: true, canManageModels: false, hasModelSettings: false,
    canCreateConversation: false, canReadConversations: false, canManageConnections: true,
    showContextInspector: false, enableChatAttachments: false,
  });
  assert.equal((await locale(cookie)).statusCode, 200);
  assert.equal(calls.length, beforeLogin);
  const check = async (expected: string) => {
    const result = await read(workspaceUrl + "?branch=other&source_id=other", cookie);
    assert.equal(result.statusCode, 200);
    assert.equal(result.headers["cache-control"], "no-store");
    assert.deepEqual(result.json(), { request_id: headers["x-request-id"], branch: "main", status: expected });
    const { body } = calls.at(-1)!;
    assert.equal(body.user_id, owner.userId);
    assert.equal(body.operation, "preflight");
    assert.equal(body.request_id, headers["x-request-id"]);
    assert.deepEqual(body.binding, binding);
  };
  await check("sidecar_missing");
  for (const [code, expected] of Object.entries({
    BRANCH_UNAVAILABLE: "branch_unavailable", LAYOUT_INVALID: "layout_invalid",
    LEDGER_INVALID: "ledger_invalid", PLUGIN_REJECTED: "ledger_invalid", UNKNOWN: "runtime_unavailable",
  })) {
    response = Response.json({ ...failure(code), binding });
    await check(expected);
  }
  response = Response.json(failure("BINDING_MISMATCH"), { status: 400 });
  await check("binding_changed");
  response = Response.json(clean);
  await check("ready");
  for (const patch of [{ source_id: binding.config_version }, { config_version: binding.source_id }, { branch: "other" }]) {
    response = Response.json({ ...clean, binding: { ...binding, ...patch } });
    await check("binding_changed");
  }
  assert.deepEqual(await getStandaloneOwner(), owner);

  step = "another member and old session";
  const other = inputs.find(input => input !== credentials)!;
  await db.query(`INSERT INTO "user"(id,name,email) VALUES ('other','Fixture',$1)`, [other.email]);
  await db.query(`INSERT INTO account(id,"userId","accountId","providerId",password)
    VALUES ('other','other','other','credential',$1)`, [await hashPassword(other.password)]);
  await assert.rejects(requireOwnerWorkspace("other"));
  await db.query(`INSERT INTO workspace_members(id,workspace_id,user_id,role) VALUES ('extra',$1,'other','owner')`,
    [owner.workspace.id]);
  await assert.rejects(requireOwnerWorkspace("other"));
  const denied = await signIn(other);
  assert(denied.statusCode >= 400 && !denied.cookies.length);
  assert.equal((await db.query(`SELECT 1 FROM "session" WHERE "userId"='other'`)).rowCount, 0);
  // Keep a genuine Better Auth cookie while simulating an existing non-owner session.
  await db.query(`UPDATE "session" SET "userId"='other'`);
  const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
  assert.equal(session?.user.id, "other");
  const beforeOther = calls.length;
  assert.equal((await read("/api/auth/get-session", cookie)).json(), null);
  assert.equal((await read(workspaceUrl, cookie)).statusCode, 403);
  assert.equal((await read("/app/capabilities", cookie)).statusCode, 403);
  assert.equal((await locale(cookie)).statusCode, 403);
  assert.equal((await db.query(`SELECT locale FROM "user" WHERE id='other'`)).rows[0].locale, null);
  assert.equal((await configureStandaloneOwner("rebind", other)).code, "invalid_credentials");
  assert.equal(calls.length, beforeOther);

  step = "explicit rebind";
  const signedIn = await signIn(credentials);
  assert.equal(signedIn.statusCode, 200);
  const prior = signedIn.cookies.map(item => item.name + "=" + item.value).join("; ");
  const authenticated = await auth.api.getSession({ headers: new Headers({ cookie: prior }) });
  assert(authenticated);
  assert.equal((await getStandaloneOwner({ session: authenticated.session }))?.userId, owner.userId);
  assert.equal(await getStandaloneOwner({ session: { id: authenticated.session.id, userId: "other" } }), null);
  await db.query(`UPDATE "session" SET "expiresAt"=NOW()-interval '1 minute' WHERE id=$1`, [authenticated.session.id]);
  assert.equal(await getStandaloneOwner({ session: authenticated.session }), null);
  await db.query(`UPDATE "session" SET "expiresAt"=NOW()+interval '1 hour' WHERE id=$1`, [authenticated.session.id]);
  const next = { ...binding, branch: "new" };
  response = Response.json({ ...failure("LAYOUT_INVALID"), binding: next });
  assert(!(await configureStandaloneOwner("rebind", credentials)).ok);
  assert.deepEqual((await getStandaloneOwner())?.binding, binding);
  response = Response.json({ ...clean, binding: next });
  step = "session epoch, approval recovery and rebind";
  const epoch = String(capabilities.headers["x-beanpilot-owner-epoch"]);
  assert.match(epoch, /^[0-9a-f]{64}$/);
  const stale = await app.inject({ method: "GET", url: "/app/capabilities",
    headers: { ...headers, cookie: prior, "x-beanpilot-owner-epoch": epoch } });
  assert.equal(stale.statusCode, 409);
  assert.notEqual(stale.headers["x-beanpilot-owner-epoch"], epoch);
  const { beginChatPublication, publicationPending } = await import("../src/db/standalone.js");
  const { createConversationForWorkspace, getConversation } = await import("../src/db/conversations.js");
  const { recoverStandaloneChat } = await import("../src/services/pending-action-history.js");
  const actions = await import("../src/db/workflows.js");
  const workspaceId = owner.workspace.id;
  const scope = { workspaceId, userId: owner.userId };
  const chat = await createConversationForWorkspace({ ...scope, name: "private-message-marker" });
  assert.ok(chat);
  const { readToolDetails, retainToolDetails } = await import("../src/db/tool-details.js");
  const original = { ...scope, binding, conversationId: chat.id, runId: "tool-1" };
  const toolWorkflow = await actions.createWorkflow({ workspaceId, conversationId: chat.id, protocolMode: "pending_action" });
  await db.query(`INSERT INTO agent_runs(id,conversation_id,workflow_id,status)
    VALUES ('tool-1',$1,$2,'succeeded'),('tool-2',$1,$2,'succeeded')`, [chat.id, toolWorkflow.id]);
  const userSession = authenticated.session.id;
  assert.deepEqual(await readToolDetails(original, userSession), [], "old runs never replay tools");
  const detail = queryDetail(original.runId);
  Object.assign(config, { retainToolDetails: false });
  await retainToolDetails(original, toolWorkflow.id, [detail]);
  Object.assign(config, { retainToolDetails: true });
  assert.deepEqual(await readToolDetails(original, userSession), []);
  await retainToolDetails(original, toolWorkflow.id, [detail]);
  await retainToolDetails(original, toolWorkflow.id, [{ ...detail, arguments: {} }]);
  assert.deepEqual(await readToolDetails(original, userSession), [detail]);
  for (const patch of [{ userId: "other" }, { workspaceId: "other" }, { binding: next },
    { conversationId: "other" }, { runId: "other" }]) {
    assert.equal(await readToolDetails({ ...original, ...patch }, userSession), null);
  }
  assert.equal(await readToolDetails(original, "stale"), null);
  const prepare = async (label: string) => {
    const wf = await actions.createWorkflow({ workspaceId, conversationId: chat.id, protocolMode: "pending_action" });
    const { action } = await actions.createPendingAction({ workflowId: wf.id, workspaceId, conversationId: chat.id,
      actionType: "change_set", schemaVersion: "1", standaloneDigest: label, idempotencyKey: label,
      expiresAt: new Date(Date.now() + 60_000), opaquePayload: { display: { diff: "private-diff-marker" } } });
    const resolutionIdempotencyKey = "resolution-" + label;
    const claim = await actions.claimPendingAction({ ...scope, actionId: action.id, resolutionIdempotencyKey });
    assert(claim.action?.claim_id);
    return { ...scope, binding, actionId: action.id, claimId: claim.action.claim_id, resolutionIdempotencyKey };
  };
  const before = await prepare("before");
  const sent = await prepare("sent");
  assert(!await beginChatPublication({ ...sent, binding: next }));
  assert(await beginChatPublication(sent));
  assert(!await beginChatPublication(sent));
  // The pending-action routes are mounted for an owner with chat history,
  // even when a personal model is no longer available.
  config.modelHistory.present = true;
  for (const command of ["request-changes", "discard"]) {
    step = "in-flight standalone " + command;
    const response = await app.inject({ method: "POST", url: "/pending-actions/" + sent.actionId + "/" + command,
      headers: { ...headers, cookie: prior + "; mcp_csrf=" + "a".repeat(32), "x-csrf-token": "a".repeat(32) }, payload: {} });
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().error.code, "PENDING_ACTION_CONFLICT");
  }
  config.modelHistory.present = false;
  step = "standalone receipt recovery";
  assert.equal((await db.query("SELECT FROM conversation_messages WHERE conversation_id=$1", [chat.id])).rowCount, 0);
  assert(!await beginChatPublication(before));
  await recoverStandaloneChat();
  assert.equal((await actions.getPendingAction(before.actionId))?.state, "expired");
  assert((await actions.getPendingAction(sent.actionId))?.reconciliation_required_at);
  assert(await publicationPending(workspaceId));
  assert.equal((await configureStandaloneOwner("rebind", credentials)).code, "publication_unconfirmed");
  await actions.resolvePendingActionApplied({ ...sent, receipt: { status: "published", commit_sha: "a".repeat(40) } });
  assert(!await publicationPending(workspaceId));
  await recoverStandaloneChat();
  await recoverStandaloneChat();
  const receipts = await db.query("SELECT blocks,content FROM conversation_messages WHERE conversation_id=$1", [chat.id]);
  assert.equal(receipts.rowCount, 2);
  assert(!JSON.stringify(receipts.rows).includes("private-"));
  assert(JSON.stringify(receipts.rows).includes("a".repeat(12)));
  const { appendConversationMessage, listConversationMessages, readReviewMessages } = await import("../src/db/conversation-messages.js");
  const { appendPendingActionUserReceipt } = await import("../src/services/pending-action-history.js");
  const sentAction = await actions.getPendingAction(sent.actionId);
  assert(sentAction);
  const review = await appendConversationMessage({
    conversationId: chat.id, role: "assistant", source: "agent",
    blocks: [{ type: "batch_preview", text: "private-preview-marker", id: "memory", pending_action_id: "transient" }],
  });
  for (let i = 0; i < 2; i++) {
    await appendPendingActionUserReceipt({
      action: { ...sentAction, id: "transient" }, actionKind: "confirm", text: "private-action-marker",
    });
  }
  const memory = await listConversationMessages(chat.id);
  assert.equal(memory.length, 4);
  const uiBlock = memory.at(-1)?.blocks[0];
  assert(uiBlock?.type === "ui_action");
  assert.equal(uiBlock.target_message_id, review.id);
  assert.equal(uiBlock.target_block_id, "memory");
  const matching = await readReviewMessages(chat.id, ["transient"], "confirm");
  assert.deepEqual(matching.map((row) => row.id), [review.id, memory.at(-1)?.id]);
  assert.deepEqual(await readReviewMessages(chat.id, ["unrelated"], "confirm"), []);
  const legacy = await appendConversationMessage({
    conversationId: chat.id, role: "system", source: "ui_action",
    blocks: [{ type: "ui_action", id: "legacy", text: "private-legacy", action: "cancel",
      target_message_id: review.id, target_block_id: "memory" }],
  });
  await appendPendingActionUserReceipt({
    action: { ...sentAction, id: "transient" }, actionKind: "cancel", text: "duplicate",
  });
  assert.equal((await listConversationMessages(chat.id)).at(-1)?.id, legacy.id);
  const stored = await db.query("SELECT blocks,content FROM conversation_messages WHERE conversation_id=$1 AND sequence>2", [chat.id]);
  assert(stored.rows.length === 3 && stored.rows.every((row) => row.content === null && row.blocks.length === 0));
  await db.query(`INSERT INTO personal_model_credentials VALUES ($1,$2,'prior','openai','test','prior','',false)`,
    [workspaceId, owner.userId]);
  assert((await configureStandaloneOwner("rebind", credentials)).ok);
  assert.equal(await getConversation(chat.id), null);
  await retainToolDetails({ ...original, runId: "tool-2" }, toolWorkflow.id, [queryDetail("tool-2")]);
  assert.equal((await db.query("SELECT FROM agent_run_tool_details")).rowCount, 0);
  assert.equal((await db.query("SELECT FROM agent_run_activities WHERE run_id LIKE 'tool-%'")).rowCount, 0);
  assert.equal((await db.query("SELECT FROM personal_model_credentials")).rowCount, 0);
  assert.deepEqual((await getStandaloneOwner())?.binding, next);
  assert.equal((await read(workspaceUrl, prior)).statusCode, 401);
  assert.equal((await read("/app/capabilities", prior)).statusCode, 401);
  // Simulate an in-flight request which authenticated just before rebind.
  const getSession = auth.api.getSession;
  const beforeRace = calls.length;
  Object.assign(auth.api, { getSession: async () => authenticated });
  try {
    assert.equal((await read(workspaceUrl, prior)).statusCode, 403);
    assert.equal((await locale(prior)).statusCode, 403);
    assert.equal(calls.length, beforeRace);
  } finally {
    Object.assign(auth.api, { getSession });
  }
  assert(calls.every(({ body, authenticated }) => authenticated && !("repo" in body) && !("ledger" in body)
    && !("branch" in body) && !("token" in body)));
  console.log("Standalone owner, binding, migration and session checks passed.");
} catch (error) {
  const kind = error instanceof Error ? error.name : "UnknownError";
  throw new Error(`Standalone owner check failed at ${step} (${kind})`);
} finally {
  globalThis.fetch = originalFetch;
  await app.close();
  await closePool?.();
  if (created) await admin.query(`DROP DATABASE "${database}"`);
  await admin.end();
}
