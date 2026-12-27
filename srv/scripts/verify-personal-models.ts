/** Fresh synthetic database, real HTTP streams and two isolated fake providers.
 * Never use an existing application database or any configured provider. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import Fastify from "fastify";
import pg from "pg";

const adminUrl = process.env.PERSONAL_TEST_ADMIN_URL;
if (!adminUrl) throw new Error("PERSONAL_TEST_ADMIN_URL required, refusing application database");
const admin = new pg.Pool({ connectionString: adminUrl });
const database = "personal_" + randomBytes(10).toString("hex");
const temp = await mkdtemp(join(tmpdir(), "personal-"));
const file = join(temp, "master");
const master = randomBytes(32);
const origin = "https://app.example.test";
const runtime = "http://agent.invalid";
const send = globalThis.fetch;
let log = "";
const app = Fastify({ disableRequestLogging: true, logger: {
  level: "debug", stream: new Writable({ write(chunk, _, done) { log += chunk; done(); } }),
} });
const keys = [0, 1, 2].map(() => randomBytes(32).toString("hex"));
let status = 200;
let partial = false;
let stall = false;
let providerChecks = true;
const hits = [0, 0];
const providers = [0, 1].map(n => {
  const mock = Fastify();
  mock.post("/v1/chat/completions", async (req, reply) => {
    hits[n]++;
    const data = req.body as { model: string; messages: { content: string }[]; stream?: boolean; thinking?: { type: string } };
    const accepted = n === 0 ? [keys[0], keys[2]] : [keys[1]];
    providerChecks &&= accepted.some(k => req.headers.authorization === "Bearer " + k)
      && data.model === (n === 0 ? "gpt-4o-mini" : "deepseek-flash")
      && (n === 0 ? !data.thinking : data.thinking?.type === "disabled")
      && !!req.headers["x-request-id"] && !req.headers.cookie;
    if (status !== 200) {
      return reply.header("Location", origin).code(status).send({ message: keys[0] });
    }
    if (!data.stream) {
      providerChecks &&= data.messages.length === 1 && ["Reply OK.", "title"].includes(data.messages[0].content);
      return { choices: [{ message: { role: "assistant", content: "OK" } }] };
    }
    providerChecks &&= data.messages[0].content === "ledger-marker-" + n;
    if (stall) {
      reply.hijack();
      reply.raw.writeHead(200, { "Content-Type": "text/event-stream" });
      reply.raw.write('data: {"choices":[{"delta":{"content":"OK"}}]}\n\n');
      return;
    }
    return reply.type("text/event-stream").send('data: {"choices":[{"delta":{"content":"OK"}}]}\n\n'
      + (partial ? "" : "data: [DONE]\n\n"));
  });
  return mock;
});

let created = false;
let closePool: (() => Promise<void>) | undefined;
let closeRelay: (() => Promise<void>) | undefined;
let step = "migrate";
try {
  await admin.query(`CREATE DATABASE "${database}"`);
  created = true;
  const target = new URL(adminUrl);
  target.pathname = "/" + database;
  Object.assign(process.env, {
    NODE_ENV: "test", DATABASE_URL: target.toString(), BEANPILOT_DEMO: "0", BEANPILOT_STANDALONE: "0",
    AGENT_CORE_URL: runtime, FRONTEND_URL: origin, BETTER_AUTH_URL: origin, RATE_LIMIT_AUTH_MAX: "200",
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), LEDGER_RUNTIME_SECRET: randomBytes(32).toString("hex"),
    OPENAI_API_KEY: "synthetic", LLM_MODEL: "hosted", BEANPILOT_MODEL_KEY_FILE: file, BEANPILOT_PERSONAL_MODELS: "1",
  });
  const targets = await Promise.all(providers.map(p => p.listen({ host: "127.0.0.1", port: 0 })));
  let runtimeVersion = 1;
  globalThis.fetch = async (input, init) => {
    if (String(input) === runtime + "/agent/v1/capabilities") return Response.json({ version: runtimeVersion, standalone: false, builtin_domain: "builtin.invalid" });
    const allowed = ["https://api.openai.com", "https://api.deepseek.com"];
    const index = allowed.findIndex(base => String(input) === base + "/v1/chat/completions");
    if (index === -1 || init?.redirect !== "manual") {
      providerChecks = false;
      throw new Error("unexpected outbound request");
    }
    return send(targets[index] + "/v1/chat/completions", init);
  };
  const pool = await import("../src/db/pool.js");
  closePool = pool.closePool;
  const { migrateDatabase } = await import("../src/db/migrate.js");
  await migrateDatabase();
  const db = pool.getPool();
  const { ensureDefaultWorkspace } = await import("../src/db/workspaces.js");
  const { auth } = await import("../src/lib/auth.js");
  const { config } = await import("../src/config.js");
  const { modelScope, selectionState, chooseForChat } = await import("../src/services/model-policy.js");
  const { personalMetadata, keyFileReady, retirePersonal } = await import("../src/services/personal-vault.js");
  const { issueGrant, createRelay } = await import("../src/services/personal-relay.js");
  const { default: routes } = await import("../src/routes/personal-model.js");
  await app.register(routes);
  await app.register((await import("../src/routes/app.js")).default);
  await app.register((await import("../src/routes/model-selection.js")).default);
  const relay = createRelay();
  closeRelay = () => relay.close();
  const relayOrigin = await relay.listen({ host: "127.0.0.1", port: 0 });
  for (const id of ["a", "b"]) {
    const email = id + "@example.test";
    await db.query('INSERT INTO "user"(id, name, email) VALUES ($1,$1,$2)', [id, email]);
    await ensureDefaultWorkspace(id, id, email);
  }
  const a = await modelScope("a");
  const b = await modelScope("b");
  Object.assign(auth.api, { getSession: async ({ headers }: { headers: Headers }) => {
    const id = headers.get("x-test-session");
    return id ? { user: { id }, session: { id: id + "-session", userId: id } } : null;
  } });
  const csrf = randomBytes(32).toString("base64url");
  const leaked = (text: string) => keys.some(key => text.includes(key));
  const post = async (id: string, action: string, payload: object | string, extra: Record<string, string> = {}) => {
    const result = await app.inject({ method: "POST", url: "/models/" + action, payload,
      headers: { origin, "content-type": "application/json", "x-test-session": id, "x-csrf-token": csrf,
        cookie: "mcp_csrf=" + csrf, ...extra } });
    assert.equal(result.headers["cache-control"], "no-store");
    assert(!leaked(result.body));
    return { status: result.statusCode, ...result.json() };
  };
  const openai = { provider: "openai", model: "gpt-4o-mini", key: keys[0] };
  const deepseek = { provider: "deepseek", model: "deepseek-flash", key: keys[1] };
  step = "authentication";
  assert.equal((await post("", "verify", openai)).status, 401);
  assert.equal((await post("a", "verify", openai, { origin: "https://attacker.invalid" })).status, 403);
  assert.equal((await post("a", "verify", openai, { authorization: "Bearer mock" })).status, 403);
  assert.equal((await post("a", "verify", openai, { cookie: "" })).status, 403);
  assert(!keyFileReady());
  await writeFile(file, master, { mode: 0o600 });
  assert(keyFileReady());
  await chmod(file, 0o644);
  assert(!keyFileReady());
  await chmod(file, 0o400);
  step = "capabilities without a built-in model";
  Object.assign(config, { llmApiKey: "" });
  const caps = async () => (await app.inject({ method: "GET", url: "/app/capabilities",
    headers: { "x-test-session": "a" } })).json();
  const empty = await caps();
  assert(empty.canManageModels && empty.hasModelSettings && !empty.canCreateConversation
    && !empty.canReadConversations && !empty.hasBuiltinModel);
  assert.equal((await selectionState(a)).response.selected, null);
  Object.assign(config, { llmApiKey: "synthetic" });
  assert.equal((await post("a", "verify", { ...openai, url: origin })).status, 400);
  assert.equal((await post("a", "verify", { ...openai, provider: "unknown" })).status, 400);
  assert.equal((await post("a", "verify", "{" + keys[0])).status, 400);
  assert.deepEqual(hits, [0, 0]);

  step = "proofs";
  const verified = async (id: string, data: typeof openai, version: string | null = null) => {
    const result = await post(id, "verify", data);
    assert(result.status === 200 && result.proof, "verification failed");
    return { ...data, proof: result.proof as string, version };
  };
  const stolen = await verified("a", openai);
  assert.equal((await post("b", "save", stolen)).status, 409);
  const changed = await verified("a", openai);
  assert.equal((await post("a", "save", { ...changed, key: keys[2] })).status, 409);
  const expired = await verified("a", openai);
  const now = Date.now;
  try {
    Date.now = () => now() + 121_000;
    assert.equal((await post("a", "save", expired)).status, 409);
  } finally { Date.now = now; }
  const aProof = await verified("a", openai);
  const bProof = await verified("b", deepseek);
  assert.equal((await post("a", "save", aProof)).status, 200);
  assert.equal((await post("a", "save", aProof)).status, 409);
  assert.equal((await post("b", "save", bProof)).status, 200);
  const meta = await personalMetadata(a);
  const second = await personalMetadata(b);
  assert(meta?.available && second?.available && !leaked(JSON.stringify(meta)));
  assert.equal(await personalMetadata({ ...a, workspaceId: b.workspaceId }), null);
  assert.equal(await personalMetadata({ ...a, bindingId: "other" }), null);
  const stored = await db.query("SELECT * FROM personal_model_credentials");
  for (const row of stored.rows) assert(!leaked(row.envelope.toString("utf8")) && !leaked(JSON.stringify(row)));

  step = "atomic selection and disabled capability";
  const initial = (await selectionState(a)).response;
  const mine = initial.choices.find(c => c.source === "personal")!;
  const builtin = initial.choices.find(c => c.source === "builtin")!;
  assert.equal(initial.selected?.id, builtin.id);
  step = "ledger consent isolation and concurrent revocation";
  const { startPermission, finishPermission, remembered } = await import("../src/services/guide-consent.js");
  const rule = { binding: "a".repeat(64), model_id: mine.id, digest: "b".repeat(64) };
  const shared = (owner = a, model = mine.id, digest = rule.digest) =>
    remembered(owner, rule.binding, model, digest);
  const delayed = await startPermission(a);
  assert.equal((await post("a", "guide", { mode: "off" })).status, 200);
  assert(!await finishPermission(a, delayed, rule));
  assert(!await shared());
  assert(await finishPermission(a, await startPermission(a), rule));
  assert(await shared());
  assert(!await shared(b) && !await shared(a, builtin.id) && !await shared(a, mine.id, "c".repeat(64)));
  assert.equal((await post("a", "guide", { mode: "off" }, { cookie: "" })).status, 403);
  assert.equal((await post("a", "guide", { mode: "off", text: "untrusted" })).status, 400);
  assert(await shared());
  step = "atomic selection";
  const preference = { id: mine.id, revision: initial.revision };
  const racing = await Promise.all([post("a", "default", preference), post("a", "default", preference)]);
  assert.deepEqual(racing.map(r => r.status).sort(), [200, 409]);
  await assert.rejects(chooseForChat("a", "stale", false, { id: builtin.id, revision: initial.revision }), /conflict/);
  assert.equal((await db.query("SELECT FROM conversations WHERE id='stale'")).rowCount, 0);
  const current = (await selectionState(a)).response;
  assert.equal((await chooseForChat("a", "bound", false, { id: mine.id, revision: current.revision }))?.source, "personal");
  const bound = (await selectionState(a, "bound")).response;
  const change = { id: builtin.id, revision: bound.revision, conversation_id: "bound", confirm: true };
  assert.equal((await post("b", "switch", change)).status, 401);
  assert.equal((await post("a", "switch", { ...change, confirm: false })).status, 400);
  config.modelHistory.present = true;
  runtimeVersion = 0;
  assert.equal((await selectionState(a, "bound")).response.selected?.available, false);
  Object.assign(config, { personalModels: false });
  await assert.rejects(chooseForChat("a", "bound", true, undefined), /conflict/);
  const paused = await caps();
  assert(paused.canReadConversations && !paused.canCreateConversation && paused.hasModelSettings);
  assert(await shared());
  assert.equal((await post("a", "switch", change)).status, 200);
  assert(!await shared());
  assert.equal((await post("a", "switch", change)).status, 409);
  assert.equal((await chooseForChat("a", "bound", true, undefined))?.source, "builtin");
  Object.assign(config, { personalModels: true });
  runtimeVersion = 1;

  step = "provider failures";
  for (const [failure, expected] of [[401,401], [429,429], [402,429], [504,504], [307,503], [500,503]]) {
    status = failure;
    assert.equal((await post("a", "verify", openai)).status, expected);
    assert.deepEqual(await personalMetadata(a), meta);
  }
  status = 200;
  step = "tenant isolation";
  const grantFor = (index: number, purpose: "chat" | "title" = "chat") =>
    issueGrant({ ...(index ? b : a), ...(index ? second : meta), requestId: "request-" + index,
      conversationId: "conversation-" + index, purpose });
  const dispatch = (token: string, n: number, body: object = {}, title = false, requestId = "request-" + n) =>
    send(relayOrigin + "/v1/chat/completions", {
      signal: AbortSignal.timeout(5_000),
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json", "x-request-id": requestId },
      body: JSON.stringify({ model: n ? deepseek.model : openai.model, stream: !title, ...body,
        messages: [{ role: "user", content: title ? "title" : "ledger-marker-" + n }] }),
    });
  const forward = async (...args: Parameters<typeof dispatch>) => {
    const reply = await dispatch(...args);
    const text = await reply.text();
    assert(!leaked(text));
    if (reply.ok) assert(text.includes(args[3] ? "OK" : "[DONE]"));
    return reply.status;
  };
  const firstGrant = await grantFor(0);
  const secondGrant = await grantFor(1);
  const before = hits.slice();
  assert.equal(await forward(firstGrant.grant, 1), 400);
  assert.equal(await forward(firstGrant.grant, 0, {}, false, "wrong-id"), 400);
  assert.equal(await forward(firstGrant.grant, 0, { model: deepseek.model }), 400);
  assert.equal(await forward(firstGrant.grant, 0, { base_url: origin }), 400);
  assert.deepEqual(hits, before);
  assert.deepEqual(await Promise.all([forward(firstGrant.grant, 0), forward(secondGrant.grant, 1)]), [200, 200]);
  assert.equal(await forward(firstGrant.grant, 0), 200);
  const title = await grantFor(0, "title");
  assert.equal(await forward(title.grant, 0, {}, true), 200);
  assert.equal(await forward(title.grant, 0, {}, true), 401);
  const revoked = await grantFor(1);
  revoked.release();
  assert.equal(await forward(revoked.grant, 1), 401);
  partial = true;
  await assert.rejects(forward(secondGrant.grant, 1));
  partial = false;
  assert.equal(await forward(secondGrant.grant, 1), 401);
  assert.equal(hits[1] - before[1], 2);
  step = "single-flight, cancellation and bounded grant";
  const slow = await grantFor(1);
  stall = true;
  const stream = (await dispatch(slow.grant, 1)).body!.getReader();
  assert.equal((await stream.read()).done, false);
  stall = false;
  assert.equal(await forward(slow.grant, 1), 429);
  slow.release();
  await assert.rejects(stream.read());
  assert.equal(await forward(slow.grant, 1), 401);
  const bounded = await grantFor(1);
  for (let i = 0; i < 24; i++) assert.equal(await forward(bounded.grant, 1), 200);
  assert.equal(await forward(bounded.grant, 1), 401);
  const elapsed = await grantFor(1);
  try {
    Date.now = () => now() + 301_000;
    assert.equal(await forward(elapsed.grant, 1), 401);
  } finally { Date.now = now; elapsed.release(); }
  for (const [failure, expected] of [[401,401], [429,429], [504,504], [307,503]]) {
    status = failure;
    const failed = await grantFor(1);
    const calls = hits[1];
    assert.equal(await forward(failed.grant, 1), expected);
    assert.equal(await forward(failed.grant, 1), 401);
    assert.equal(hits[1], calls + 1);
  }
  status = 200;

  step = "atomic replacement";
  assert(await finishPermission(a, await startPermission(a), rule));
  const attempts = await Promise.all([0,1].map(() => verified("a", { ...openai, key: keys[2] }, meta.version)));
  const results = await Promise.all(attempts.map(p => post("a", "save", p)));
  assert.deepEqual(results.map(r => r.status).sort(), [200,409]);
  assert.equal(await forward(firstGrant.grant, 0), 401);
  await assert.rejects(grantFor(0));
  const replacement = await personalMetadata(a);
  assert(replacement?.available && replacement.version !== meta.version);
  assert(!await shared());
  assert.equal((await post("a", "remove", { version: meta.version })).status, 409);
  step = "rotation and removal";
  await chmod(file, 0o600);
  await writeFile(file, randomBytes(32));
  assert.equal((await personalMetadata(a))?.available, false);
  await rm(file);
  assert.equal((await personalMetadata(a))?.available, false);
  assert.equal((await post("a", "remove", { version: replacement.version })).status, 200);
  assert.equal(await personalMetadata(a), null);
  await writeFile(file, master, { mode: 0o600 });
  assert.deepEqual(await personalMetadata(b), second);
  step = "restart and restored database";
  await closePool();
  const restored = database + "_restored";
  await admin.query(`CREATE DATABASE "${restored}" TEMPLATE "${database}"`);
  const savedUrl = config.databaseUrl;
  try {
    target.pathname = "/" + restored;
    Object.assign(config, { databaseUrl: target.toString() });
    assert.equal((await personalMetadata(b))?.available, false);
    await assert.rejects(grantFor(1));
  } finally {
    await closePool();
    Object.assign(config, { databaseUrl: savedUrl });
    await admin.query(`DROP DATABASE "${restored}"`);
  }
  assert.deepEqual(await personalMetadata(b), second);
  await retirePersonal(b, second.version, "disable");
  assert.equal((await personalMetadata(b))?.available, false);
  await pool.getPool().query('DELETE FROM "user" WHERE id=$1', ["b"]);
  assert.equal(await personalMetadata(b), null);
  assert(providerChecks && !leaked(log));
  console.log("Personal model storage, session, proofs, dispatch, rotation and revocation passed");
} catch (error) {
  console.error("Personal model check failed", step, error instanceof Error ? error.name : "unknown",
    error instanceof Error && error.stack?.match(/verify-personal-models.ts:\d+/)?.[0]);
  process.exitCode = 1;
} finally {
  globalThis.fetch = send;
  await closeRelay?.();
  await app.close();
  await Promise.all(providers.map(p => p.close()));
  await closePool?.();
  if (created) await admin.query(`DROP DATABASE "${database}"`);
  await admin.end();
  await rm(temp, { recursive: true, force: true });
}
