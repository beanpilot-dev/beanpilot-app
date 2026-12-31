/** Fresh synthetic database, real HTTP streams and isolated fake providers.
 * Never use an existing application database or any configured provider. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import Fastify from "fastify";
import pg from "pg";
import snapshot from "../src/services/model-catalog.snapshot.json" with { type: "json" };
import registry from "../src/services/model-providers.json" with { type: "json" };

const adminUrl = process.env.PERSONAL_TEST_ADMIN_URL;
if (!adminUrl) throw new Error("PERSONAL_TEST_ADMIN_URL required, refusing application database");
// Docker uses a positive allowlist. TypeScript on the host will not catch a
// missing data file in the release build context.
const context = await readFile(new URL("../.dockerignore", import.meta.url), "utf8");
for (const file of ["ledger-tools.json", "model-catalog.snapshot.json", "model-providers.json"]) {
  assert(context.split(/\r?\n/).includes("!src/services/" + file), "Missing catalog in Docker context");
}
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
const keys = Array.from({ length: 10 }, () => randomBytes(32).toString("hex"));
let status = 200;
let partial = false;
let stall = false;
let providerChecks = true;
const destinations = [
  { host: "api.openai.com", models: ["gpt-4o-mini", "gpt-5.4-mini", "gpt-6.3-astra", "ft:org:123"], accepted: [keys[0], keys[2]] },
  { host: "api.deepseek.com", models: ["deepseek-flash"], accepted: [keys[1]] },
  { host: "api.mistral.ai", models: ["ministral-8b-latest"], accepted: [keys[3]] },
  { host: "models.fixture.invalid", models: ["org/model:1.0"], accepted: [keys[4]] },
  { host: "api.anthropic.com", models: ["claude-sonnet-4-6"], accepted: [keys[5]] },
  { host: "generativelanguage.googleapis.com", base: "/v1beta/openai",
    models: ["gemini-2.5-flash-lite", "gemma-4-31b-it"], accepted: [keys[6]] },
  { host: "dashscope.aliyuncs.com", base: "/compatible-mode/v1", models: ["qwen3.6-plus"], accepted: [keys[7]] },
  { host: "openrouter.ai", base: "/api/v1", models: ["example/test"], accepted: [keys[8]] },
  { host: "dashscope.aliyuncs.com", models: ["existing-model"], accepted: [keys[9]] },
];
const hits: number[] = destinations.map(() => 0);
const providers = destinations.map(({ models, accepted }, n) => {
  const mock = Fastify();
  mock.post("/v1/chat/completions", async (req, reply) => {
    hits[n]++;
    const data = req.body as { model: string; messages: { content: string }[]; stream?: boolean; thinking?: { type: string } };
    providerChecks &&= accepted.some(k => req.headers.authorization === "Bearer " + k)
      && models.includes(data.model)
      && (n === 1 ? data.thinking?.type === "disabled" : !data.thinking)
      && !!req.headers["x-request-id"] && !req.headers.cookie;
    if (status !== 200) {
      return reply.header("Location", origin).code(status).send({ message: keys[0] });
    }
    if (!data.stream) {
      providerChecks &&= data.messages.length === 1 && ["Reply OK.", "title"].includes(data.messages[0].content);
      if (data.messages[0].content === "Reply OK.") {
        providerChecks &&= n === 0 ? "max_completion_tokens" in data && !("max_tokens" in data) : "max_tokens" in data;
      }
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
    BEANPILOT_MODEL_COMPAT_DOMAINS: [destinations[3].host, destinations[8].host].join(","),
  });
  const targets = await Promise.all(providers.map(p => p.listen({ host: "127.0.0.1", port: 0 })));
  let runtimeVersion = 1;
  let guideEnabled = false;
  let expanded = false;
  globalThis.fetch = async (input, init) => {
    if (String(input) === runtime + "/agent/v1/capabilities") return Response.json({
      version: runtimeVersion, standalone: false, builtin_domain: "builtin.invalid",
      ...(guideEnabled && { ledger_guide: 1 }), ...(expanded && { model_catalog: 1 }),
    });
    const index = destinations.findIndex(({ host, base }) =>
      String(input) === "https://" + host + (base ?? "/v1") + "/chat/completions");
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
  const { seedHostedLedger } = await import("./hosted-ledger-fixture.js");
  await seedHostedLedger(a.workspaceId);
  await seedHostedLedger(b.workspaceId);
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
  step = "catalog and recipient validation";
  const { compatibleProviders, completionPath, resolvePersonalModel } = await import("../src/services/model-catalog.js");
  const { importProvider, importStandaloneModel } = await import("../src/db/model-import.js");
  assert.equal(importProvider("openai"), "openai");
  assert.equal(importProvider("wafer.ai"), undefined);
  assert.equal(importProvider("id:wafer.ai"), "wafer.ai");
  assert.equal(importProvider("host:wafer.ai"), undefined);
  assert.equal(importProvider("host:" + destinations[3].host), compatibleProviders(destinations[3].host)[0].provider);
  assert.equal(importProvider("host:" + destinations[6].host), compatibleProviders(destinations[6].host)[0].provider);
  assert.equal(importProvider("host:https://untrusted.invalid"), undefined);
  await assert.rejects(importStandaloneModel({}, false), /Standalone mode required/);
  for (const host of ["http://untrusted.invalid", "host:80", "127.0.0.1", "localhost", "a.localhost",
    "api.openai.com", "h@host.net", "foo.net/a", "a..b", "foo.net?x", "*.example.net", "foo.net,"]) {
    assert.throws(() => compatibleProviders(host));
  }
  const legacy = (await selectionState(a)).response;
  assert.equal(legacy.catalog.length, 2);
  assert(!legacy.custom_model_providers);
  assert.equal((await post("a", "verify", { ...openai, model: "gpt-5.4-mini" })).status, 400);
  assert.equal((await post("a", "verify", { ...openai, model: "gpt-6.3-astra" })).status, 400);
  expanded = true;
  const modern = (await selectionState(a)).response;
  assert(modern.catalog.some(p => p.model === "gpt-5.4-mini" && p.domain === destinations[0].host));
  assert(modern.catalog.some(p => p.model === "ministral-8b-latest" && p.domain === destinations[2].host));
  const getModels = (view: string) => app.inject({ method: "GET", url: "/models?view=" + view,
    headers: { "x-test-session": "a" } });
  const chat = await getModels("chat");
  assert.equal(chat.statusCode, 200);
  assert.deepEqual(chat.json().catalog, []);
  assert(!chat.json().custom_model_providers && !chat.body.includes("recipient_id") && chat.body.length < 4096);
  const grouped = (await getModels("settings")).json();
  assert.deepEqual(grouped.catalog, []);
  assert.deepEqual(grouped.choices, chat.json().choices);
  assert(grouped.custom_model_providers.length > 200);
  const suggestions = new Map<string, string[]>(grouped.custom_model_providers.map(
    (p: { provider: string; models: string[] }) => [p.provider, p.models]));
  for (const [provider, ids] of Object.entries(snapshot.models)) {
    const original = legacy.catalog.filter(item => item.provider === provider).map(item => item.model);
    assert.deepEqual(suggestions.get(provider), [...new Set([...ids, ...original])]);
  }
  const recipients = new Map<string, string>(grouped.custom_model_providers.map(
    (p: { provider: string; recipient_id: string }) => [p.provider, p.recipient_id]));
  for (const id of recipients.values()) assert.match(id, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(new Set(recipients.values()).size, recipients.size);
  const withRecipient = (payload: typeof openai) => ({ ...payload, recipient_id: recipients.get(payload.provider) });
  assert(grouped.custom_model_providers.some((p: {provider: string; domain: string; models: string[]}) => p.provider === "anthropic"
    && p.domain === destinations[4].host && p.models.includes("claude-sonnet-4-6")));
  assert.equal((await getModels("unrecognized")).statusCode, 400);
  // An operator may already have the domain configured on its historical
  // /v1 endpoint. Never silently map its credential to a new preset.
  const [existing] = compatibleProviders(destinations[6].host);
  assert(existing.provider.startsWith("compatible-"));
  assert.deepEqual(grouped.custom_model_providers
    .filter((p: { domain: string }) => p.domain === destinations[6].host)
    .map((p: { provider: string }) => p.provider), ["alibaba-cn", existing.provider]);
  assert.equal(completionPath(existing.provider), "/v1/chat/completions");
  assert.equal(completionPath("alibaba-cn"), "/compatible-mode/v1/chat/completions");
  for (const id of ["github-copilot", "azure", "lmstudio", "unknown", "https://other.invalid"]) {
    assert(!resolvePersonalModel({ provider: id, model: "fixture" }));
  }
  const compat = modern.custom_model_providers?.find(p => p.domain === destinations[3].host);
  assert(compat);
  const old = compatibleProviders("old.fixture.invalid")[0];
  assert.notEqual(old.provider, compat.provider);
  assert.equal((await post("a", "verify", { ...openai, provider: old.provider })).status, 400);
  for (const model of ["", "a/b/../x", "https://host", "name.env", "a\n", "a".repeat(129)]) {
    assert.equal((await post("a", "verify", { ...openai, model })).status, 400);
  }
  // The key must not leave the server on a stale or missing recipient
  // claim. Even the legacy exception is tied to the original host.
  const probe = { provider: "alibaba-cn", model: "qwen3.6-plus", key: keys[7] };
  assert.equal((await post("a", "verify", probe)).status, 409);
  assert.equal((await post("a", "verify", { ...probe, recipient_id: recipients.get(existing.provider) })).status, 409);
  assert.equal((await post("a", "verify", { ...openai, recipient_id: recipients.get("deepseek") })).status, 409);
  assert.equal((await post("a", "verify", { ...openai, recipient_id: "bad" })).status, 400);
  const custom = { provider: compat.provider, model: "org/model:1.0", key: keys[4] };
  for (const payload of [openai, probe, custom]) {
    const entry = modern.custom_model_providers?.find(p => p.provider === payload.provider);
    assert(entry);
    const original = entry.domain;
    try {
      entry.domain = destinations[1].host;
      assert.equal((await post("a", "verify", withRecipient(payload))).status, 409);
      assert.equal((await post("a", "verify", payload)).status, 409);
    } finally { entry.domain = original; }
  }
  assert(hits.every(count => count === 0));

  step = "proofs";
  const verified = async (id: string, data: typeof openai, version: string | null = null) => {
    const result = await post(id, "verify", withRecipient(data));
    assert(result.status === 200 && result.proof, "verification failed");
    return { ...data, proof: result.proof as string, version };
  };
  // Old clients can only omit the ID at fixed historical destinations.
  for (const payload of [openai, deepseek, custom,
    { provider: "mistral", model: "ministral-8b-latest", key: keys[3] }]) {
    assert.equal((await post("a", "verify", payload)).status, 200);
  }
  const stolen = await verified("a", openai);
  assert.equal((await post("b", "save", stolen)).status, 409);
  const changed = await verified("a", openai);
  assert.equal((await post("a", "save", { ...changed, key: keys[2] })).status, 409);
  const changedModel = await verified("a", openai);
  assert.equal((await post("a", "save", { ...changedModel, model: "gpt-5.4-mini" })).status, 409);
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
  assert(!initial.sends.includes("ledger_guide"));
  guideEnabled = true;
  assert((await selectionState(a)).response.sends.includes("ledger_guide"));
  const preference = { id: mine.id, revision: initial.revision };
  const racing = await Promise.all([post("a", "default", preference), post("a", "default", preference)]);
  assert.deepEqual(racing.map(r => r.status).sort(), [200, 409]);
  await assert.rejects(chooseForChat("a", "stale", false, { id: builtin.id, revision: initial.revision }), /conflict/);
  assert.equal((await db.query("SELECT FROM conversations WHERE id='stale'")).rowCount, 0);
  const current = (await selectionState(a)).response;
  assert.equal((await chooseForChat("a", "bound", false, { id: mine.id, revision: current.revision }))?.source, "personal");
  const bound = (await selectionState(a, "bound")).response;
  const change = { id: builtin.id, revision: bound.revision, conversation_id: "bound", confirm: true };
  await db.query("UPDATE github_repositories SET default_branch='other' WHERE workspace_id=$1", [a.workspaceId]);
  await assert.rejects(selectionState(a, "bound"), /unauthorized/);
  await assert.rejects(chooseForChat("a", "bound", true, { id: mine.id, revision: bound.revision }), /unauthorized/);
  assert.equal((await post("a", "switch", change)).status, 401);
  await db.query("UPDATE github_repositories SET default_branch='books' WHERE workspace_id=$1", [a.workspaceId]);
  assert.equal((await post("b", "switch", change)).status, 401);
  assert.equal((await post("a", "switch", { ...change, confirm: false })).status, 400);
  config.modelHistory.present = true;
  runtimeVersion = 0;
  assert.equal((await selectionState(a, "bound")).response.selected?.available, false);
  Object.assign(config, { personalModels: false });
  await assert.rejects(chooseForChat("a", "bound", true, undefined), /conflict/);
  const paused = await caps();
  assert(paused.canReadConversations && !paused.canCreateConversation && paused.hasModelSettings);
  assert.equal((await post("a", "switch", change)).status, 200);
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
  const { createConversationForWorkspace } = await import("../src/db/conversations.js");
  const conversations: string[] = [];
  for (const owner of [a, b]) {
    const conversation = await createConversationForWorkspace({
      userId: owner.userId, workspaceId: owner.workspaceId, name: "fixture",
    });
    assert.ok(conversation);
    conversations.push(conversation.id);
  }
  const grantFor = (index: number, purpose: "chat" | "title" = "chat") =>
    issueGrant({ ...(index ? b : a), ...(index ? second : meta), requestId: "request-" + index,
      conversationId: conversations[index], purpose });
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
  const priorGrant = await grantFor(0);
  const priorHits = hits[0];
  await db.query("UPDATE github_repositories SET default_branch='changed' WHERE workspace_id=$1", [a.workspaceId]);
  await assert.rejects(grantFor(0), /model_unauthorized/);
  await assert.rejects(grantFor(0, "title"), /model_unauthorized/);
  assert.equal(await forward(priorGrant.grant, 0), 401);
  assert.equal(hits[0], priorHits);
  await db.query("UPDATE github_repositories SET default_branch='books' WHERE workspace_id=$1", [a.workspaceId]);
  assert.equal(await forward(priorGrant.grant, 0), 401);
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
    const calls: number = hits[1];
    assert.equal(await forward(failed.grant, 1), expected);
    assert.equal(await forward(failed.grant, 1), 401);
    assert.equal(hits[1], calls + 1);
  }
  status = 200;

  step = "atomic replacement";
  const attempts = await Promise.all([0,1].map(() => verified("a", { ...openai, key: keys[2] }, meta.version)));
  const results = await Promise.all(attempts.map(p => post("a", "save", p)));
  assert.deepEqual(results.map(r => r.status).sort(), [200,409]);
  assert.equal(await forward(firstGrant.grant, 0), 401);
  await assert.rejects(grantFor(0));
  const replacement = await personalMetadata(a);
  assert(replacement?.available && replacement.version !== meta.version);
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
  step = "new profiles, custom models, rollback and revocation";
  for (const [index, provider, model] of [
    [0, "openai", "gpt-5.4-mini"], [0, "openai", "gpt-6.3-astra"], [0, "openai", "ft:org:123"],
    [2, "mistral", "ministral-8b-latest"], [3, compat.provider, "org/model:1.0"],
    [4, "anthropic", "claude-sonnet-4-6"], [5, "google", "gemini-2.5-flash-lite"],
    [5, "google", "gemma-4-31b-it"],
    [6, "alibaba-cn", "qwen3.6-plus"], [7, "openrouter", "example/test"],
    [8, existing.provider, "existing-model"],
  ] as const) {
    const payload = { provider, model, key: destinations[index].accepted[0] };
    const proof = await verified("a", payload);
    assert.equal((await post("a", "save", proof)).status, 200);
    const config = (await selectionState(a, "bound")).response;
    const selected = config.choices.find(c => c.source === "personal")!;
    assert(selected.available && selected.domain === destinations[index].host && selected.model === model);
    assert.notEqual(config.selected?.id, selected.id);
    assert.equal((await post("a", "switch", { ...change, id: selected.id, revision: config.revision })).status, 200);
    const metadata = await personalMetadata(a);
    assert(metadata?.available && metadata.model === model);
    const create = (purpose: "chat" | "title") => issueGrant({
      ...a, ...metadata, conversationId: "bound", requestId: "request-" + index, purpose,
    });
    const grant = await create("chat");
    assert.equal(grant.profile, index === 0 ? "openai" : "compatible");
    assert.equal(await forward(grant.grant, index, { model: openai.model }), 400);
    assert.equal(await forward(grant.grant, index, { model }), 200);
    const title = await create("title");
    assert.equal(await forward(title.grant, index, { model }, true), 200);
    if (provider === "alibaba-cn" || provider === "anthropic" || provider === "mistral") {
      // Simulate a later registry revision changing only the route. One
      // replacement even matches a working custom endpoint on the same host.
      const replacementProof = await verified("a", payload, metadata.version);
      const outstanding = await create("chat");
      const priorRouteHits: number[] = [...hits];
      const route: { name: string; base?: string } = registry.providers[provider];
      const original = route.base;
      try {
        route.base = original ? "/v1" : "/other";
        assert.equal(completionPath(provider), route.base + "/chat/completions");
        assert.equal((await post("a", "verify", withRecipient(payload))).status, 409);
        assert.equal((await post("a", "verify", payload)).status, 409);
        assert.equal((await post("a", "save", replacementProof)).status, 409);
        assert.equal((await personalMetadata(a))?.available, false);
        await assert.rejects(create("title"), /model_unauthorized/);
        assert.equal(await forward(outstanding.grant, index, { model }), 401);
        assert.deepEqual(hits, priorRouteHits);
      } finally {
        outstanding.release();
        if (original === undefined) delete route.base;
        else route.base = original;
      }
      assert.deepEqual(await personalMetadata(a), metadata);
    }
    expanded = false;
    assert.equal((await selectionState(a, "bound")).response.selected?.available, false);
    assert.equal((await post("a", "verify", payload)).status, 400);
    expanded = true;
    assert.equal((await selectionState(a, "bound")).response.selected?.available, true);
    assert.equal((await post("a", "remove", { version: metadata.version })).status, 200);
    assert.equal(await forward(grant.grant, index, { model }), 401);
  }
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
  await pool.getPool().query("DELETE FROM conversations WHERE id=$1 AND user_id=$2", [conversations[1], "b"]);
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
