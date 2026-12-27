/** Real routes and PostgreSQL; GitHub and browser authentication are synthetic. */
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import pg from "pg";

const adminUrl = process.env.GITHUB_RECONNECT_TEST_ADMIN_URL;
if (!adminUrl) throw new Error("GITHUB_RECONNECT_TEST_ADMIN_URL required; refusing application database");
const admin = new pg.Pool({ connectionString: adminUrl });
const name = `github_reconnect_${process.pid}_${randomBytes(5).toString("hex")}`;
const temp = await mkdtemp(join(tmpdir(), "github-reconnect-"));
let pool: pg.Pool | undefined;
let closePool: (() => Promise<void>) | undefined;
let app: ReturnType<typeof Fastify> | undefined;
const originalFetch = globalThis.fetch;
try {
  await admin.query(`CREATE DATABASE "${name}"`);
  const target = new URL(adminUrl); target.pathname = `/${name}`;
  process.env.DATABASE_URL = target.toString();
  process.env.FRONTEND_URL = "http://localhost:3000";
  process.env.GITHUB_APP_ID = "123";
  process.env.GITHUB_APP_CLIENT_ID = "synthetic-client";
  process.env.GITHUB_APP_CLIENT_SECRET = "synthetic-secret";
  process.env.GITHUB_APP_INSTALL_URL = "https://github.com/apps/synthetic/installations/new";
  const keyPath = join(temp, "private.pem");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  await writeFile(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  process.env.GITHUB_APP_PRIVATE_KEY_PATH = keyPath;
  const { migrateDatabase } = await import("../src/db/migrate.js");
  closePool = (await import("../src/db/pool.js")).closePool;
  await migrateDatabase();
  pool = new pg.Pool({ connectionString: target.toString() });
  const { ensureDefaultWorkspace } = await import("../src/db/workspaces.js");
  for (const id of ["owner", "other"]) {
    await pool.query('INSERT INTO "user" (id, name, email) VALUES ($1, $1, $2)', [id, `${id}@example.test`]);
    await ensureDefaultWorkspace(id, id, `${id}@example.test`);
  }
  const { auth } = await import("../src/lib/auth.js");
  Object.assign(auth.api, { getSession: async ({ headers }: { headers: Headers }) => {
    const id = headers.get("x-test-owner");
    return id ? { user: { id }, session: { id: "test-session", userId: id } } : null;
  } });
  let installations: Array<{ id: number; app_id: number }> = [{ id: 456, app_id: 123 }];
  let repositoryCount = 1;
  let suspended = false;
  let contents = "write";
  let exchanges = 0;
  let details = 0;
  let listPages: number[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    let value: unknown;
    if (url.pathname === "/login/oauth/access_token") { exchanges++; value = { access_token: "synthetic-token" }; }
    else if (url.pathname === "/user") value = { id: 789, login: "synthetic", avatar_url: null };
    else if (url.pathname === "/user/installations") {
      const page = Number(url.searchParams.get("page")); listPages.push(page);
      value = { installations: installations.slice((page - 1) * 100, page * 100) };
    }
    else if (url.pathname === "/app/installations/456") {
      details++;
      value = { id: 456, account: { id: 789, login: "synthetic" }, target_type: "User", repository_selection: "selected", permissions: { contents }, suspended_at: suspended ? new Date().toISOString() : null };
    }
    else if (url.pathname === "/app/installations/456/access_tokens") value = { token: "synthetic-install-token", permissions: { contents: "write" } };
    else if (url.pathname === "/installation/repositories") value = { repositories: Array.from({ length: repositoryCount }, (_, i) => ({ id: 900 + i, full_name: `synthetic/repo-${i}`, owner: { login: "synthetic" }, private: true, default_branch: "main" })) };
    else throw new Error("Unexpected synthetic GitHub request");
    return new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  const { default: routes } = await import("../src/routes/github.js");
  app = Fastify({ logger: false }); await app.register(routes);
  const headers = { "x-test-owner": "owner", accept: "application/json" };
  async function reset(): Promise<void> {
    await pool!.query("UPDATE workspaces SET integration_status='not_connected', integration_status_reason=NULL");
  }
  async function start(mode = "reconnect"): Promise<URL> {
    const response = await app!.inject({ method: "GET", url: `/github/connect?mode=${mode}`, headers });
    assert.equal(response.statusCode, 200);
    return new URL(response.json().redirect_url);
  }
  async function callback(state: string, owner = "owner", extra = ""): Promise<URL> {
    const response = await app!.inject({ method: "GET", url: `/github/callback?state=${encodeURIComponent(state)}&code=synthetic-code${extra}`, headers: { "x-test-owner": owner } });
    assert.equal(response.statusCode, 302);
    return new URL(response.headers.location!);
  }
  assert.equal((await app.inject({ method: "GET", url: "/github/connect?mode=reconnect" })).statusCode, 401);
  const initial = await start("install");
  assert.ok(initial.pathname.endsWith("/installations/new"));
  assert.ok(!initial.searchParams.get("state")!.startsWith("reconnect:"));
  assert.equal((await app.inject({ method: "GET", url: "/github/connect?mode=garbage", headers })).statusCode, 400);
  const untouched = await pool.query("SELECT status FROM onboarding_sessions WHERE state=$1", [initial.searchParams.get("state")]);
  assert.equal(untouched.rows[0].status, "installing");
  assert.equal((await pool.query("SELECT integration_status FROM workspaces WHERE id=(SELECT workspace_id FROM onboarding_sessions WHERE state=$1)", [initial.searchParams.get("state")])).rows[0].integration_status, "installing");
  const recovery = await start();
  assert.equal(recovery.pathname, "/login/oauth/authorize");
  assert.equal(recovery.searchParams.get("client_id"), "synthetic-client");
  const state = recovery.searchParams.get("state")!;
  assert.ok(state.startsWith("reconnect:"));
  assert.equal((await callback(state, "other")).searchParams.get("onboarding_reason"), "onboarding_state_owner_mismatch");
  assert.equal(exchanges, 0);
  // The rightful owner can still complete; forged installation_id is ignored.
  const completed = await callback(state, "owner", "&installation_id=999999");
  assert.equal(completed.searchParams.get("onboarding_status"), "setting_up", completed.searchParams.get("onboarding_reason") ?? "unknown");
  assert.equal(details, 1);
  assert.equal((await pool.query("SELECT installation_id FROM github_installations")).rows[0].installation_id, "456");
  const replay = await callback(state);
  assert.equal(replay.searchParams.get("onboarding_reason"), "replayed_onboarding_state");
  assert.equal((await pool.query("SELECT integration_status FROM workspaces WHERE id=(SELECT workspace_id FROM onboarding_sessions WHERE state=$1)", [state])).rows[0].integration_status, "setting_up");
  assert.equal(exchanges, 1, "replay must not exchange code or bind again");
  // Snapshot display reads must not perform GitHub I/O, even for stale health.
  // Ordinary status reads and explicit rechecks retain live verification.
  await pool.query("UPDATE github_installations SET last_check_status='healthy', last_checked_at=now()-interval '10 minutes'");
  const detailsBeforeSnapshot = details;
  const snapshot = await app.inject({ method: "GET", url: "/github/status?recheck=false", headers });
  assert.equal(snapshot.statusCode, 200);
  assert.equal(snapshot.json().github_check.status, "healthy");
  assert.equal(details, detailsBeforeSnapshot, "snapshot read must not check GitHub");
  assert.equal((await app.inject({ method: "GET", url: "/github/status?recheck=false" })).statusCode, 401);
  const refreshedStatus = await app.inject({ method: "GET", url: "/github/status", headers });
  assert.equal(refreshedStatus.statusCode, 200);
  assert.equal(details, detailsBeforeSnapshot + 1, "normal stale status read must still check GitHub");
  await reset();
  const expired = (await start()).searchParams.get("state")!;
  await pool.query("UPDATE onboarding_sessions SET expires_at=now()-interval '1 minute' WHERE state=$1", [expired]);
  assert.equal((await callback(expired)).searchParams.get("onboarding_reason"), "expired_onboarding_state");
  assert.equal(exchanges, 1);
  for (const [candidateIds, expected] of [
    [[{ id: 111, app_id: 999 }], "no_existing_installation"],
    [[{ id: 456, app_id: 123 }, { id: 457, app_id: 123 }], "multiple_existing_installations"],
  ] as const) {
    await reset(); installations = [...candidateIds];
    const current = (await start()).searchParams.get("state")!;
    assert.equal((await callback(current)).searchParams.get("onboarding_reason"), expected);
  }
  installations = [{ id: 456, app_id: 123 }];
  for (const [scenario, expected] of [["suspended", "installation_suspended"], ["permission", "missing_contents_write_permission"], ["repositories", "select_exactly_one_repository"]]) {
    await reset(); suspended = scenario === "suspended"; contents = scenario === "permission" ? "read" : "write"; repositoryCount = scenario === "repositories" ? 2 : 1;
    const current = (await start()).searchParams.get("state")!;
    assert.equal((await callback(current)).searchParams.get("onboarding_reason"), expected);
  }
  const { fetchUserInstallationIds, selectUserInstallation } = await import("../src/services/github.js");
  installations = [...Array.from({ length: 100 }, (_, id) => ({ id: id + 1000, app_id: 999 })), { id: 456, app_id: 123 }];
  listPages = [];
  assert.deepEqual(await fetchUserInstallationIds("synthetic-token"), [456]);
  assert.deepEqual(listPages, [1, 2]);
  assert.throws(() => selectUserInstallation([456], 999), /github_user_cannot_access_installation/);
  console.log("PASS: initial install, reconnect callback, owner binding, forged ID, expiry, replay, app filtering/pagination and installation/repository checks");
} finally {
  globalThis.fetch = originalFetch;
  await app?.close(); await closePool?.(); await pool?.end();
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); await admin.end();
  await rm(temp, { recursive: true, force: true });
}
