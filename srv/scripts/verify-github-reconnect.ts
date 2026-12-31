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
  process.env.BETTER_AUTH_URL = process.env.FRONTEND_URL = "http://localhost:3000";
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
  for (const id of ["owner", "other", "third", "racer-a", "racer-b", "donor", "receiver"]) {
    await pool.query('INSERT INTO "user" (id, name, email) VALUES ($1, $1, $2)', [id, `${id}@example.test`]);
    await ensureDefaultWorkspace(id, id, `${id}@example.test`);
  }
  const { auth } = await import("../src/lib/auth.js");
  Object.assign(auth.api, { getSession: async ({ headers }: { headers: Headers }) => {
    const id = headers.get("x-test-owner");
    return id ? { user: { id }, session: { id: "test-session", userId: id } } : null;
  } });
  let installations: Array<{ id: number; app_id: number }> = [{ id: 456, app_id: 123 }];
  let installationId = 456;
  let repoId = 900;
  let repositoryCount = 1;
  let suspended = false;
  let contents = "write";
  let visible = true;
  let push = true;
  let exchanges = 0;
  let details = 0;
  let beforeIdentity: (() => Promise<void>) | undefined;
  let beforeDetails: (() => Promise<void>) | undefined;
  let listPages: number[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    let value: unknown;
    if (url.pathname === "/login/oauth/access_token") { exchanges++; value = { access_token: "synthetic-token" }; }
    else if (url.pathname === "/user") {
      if (beforeIdentity) await beforeIdentity();
      value = { id: 789, login: "synthetic", avatar_url: null };
    }
    else if (url.pathname === "/user/installations") {
      const page = Number(url.searchParams.get("page")); listPages.push(page);
      value = { installations: installations.slice((page - 1) * 100, page * 100) };
    }
    else if (url.pathname === `/user/installations/${installationId}/repositories`) {
      value = { repositories: visible ? [{ id: repoId, permissions: { pull: true, push } }] : [] };
    }
    else if (url.pathname === `/app/installations/${installationId}`) {
      if (beforeDetails) await beforeDetails();
      details++;
      value = { id: installationId, account: { id: 789, login: "synthetic" }, target_type: "User", repository_selection: "selected", permissions: { contents }, suspended_at: suspended ? new Date().toISOString() : null };
    }
    else if (url.pathname === `/app/installations/${installationId}/access_tokens`) {
      assert.deepEqual(JSON.parse(String(init?.body)), { permissions: { metadata: "read" } });
      value = { token: "synthetic-install-token", permissions: { metadata: "read" },
        expires_at: new Date(Date.now() + 3600_000).toISOString() };
    }
    else if (url.pathname === "/installation/repositories") value = { repositories: Array.from({ length: repositoryCount }, (_, i) => ({ id: repoId + i, full_name: `synthetic/repo-${i}`, owner: { login: "synthetic" }, private: true, default_branch: "main" })) };
    else throw new Error("Unexpected synthetic GitHub request");
    return new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  const { default: routes } = await import("../src/routes/github.js");
  app = Fastify({ logger: false }); await app.register(routes);
  await app.register((await import("../src/routes/onboarding.js")).default);
  const headers = { "x-test-owner": "owner", accept: "application/json" };
  const { getGitHubWorkspaceSnapshot, resetGitHubBindingForWorkspace, getWorkspaceHealthRevision, commitWorkspaceHealth } = await import("../src/db/github.js");
  async function selection(owner = "owner") {
    const result = await pool!.query(`SELECT w.id, w.integration_status, w.integration_status_reason, w.management_enabled,
        w.management_version, c.setup_status, c.beancount_entry_path, c.read_revision, c.repository_id,
        r.repo_id, r.enabled_status, i.installation_id, a.id AS attempt
      FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id
      LEFT JOIN workspace_ledger_configs c ON c.workspace_id=w.id
      LEFT JOIN github_repositories r ON r.id=c.repository_id
      LEFT JOIN github_installations i ON i.id=r.installation_id
      LEFT JOIN ledger_setup_attempts a ON a.workspace_id=w.id AND a.status='active'
      WHERE m.user_id=$1 AND m.role='owner'`, [owner]);
    assert.equal(result.rowCount, 1);
    return result.rows[0];
  }
  async function reset(owner = "owner") {
    const { id } = await selection(owner);
    const snapshot = await getGitHubWorkspaceSnapshot(id, owner);
    assert.ok(snapshot?.accessId);
    assert.ok(await resetGitHubBindingForWorkspace(id, owner, snapshot.accessId));
  }
  async function start(mode = "reconnect", owner = "owner"): Promise<URL> {
    const response = await app!.inject({ method: "GET", url: `/github/connect?mode=${mode}`, headers: { ...headers, "x-test-owner": owner } });
    assert.equal(response.statusCode, 200);
    return new URL(response.json().redirect_url);
  }
  async function callback(state: string, owner = "owner", extra = ""): Promise<URL> {
    const response = await app!.inject({ method: "GET", url: `/github/callback?state=${encodeURIComponent(state)}&code=synthetic-code${extra}`, headers: { "x-test-owner": owner } });
    assert.equal(response.statusCode, 302);
    return new URL(response.headers.location!);
  }
  assert.equal((await app.inject({ method: "GET", url: "/github/connect?mode=reconnect" })).statusCode, 401);
  // Deliver revocation after the user-scoped lookup, while the callback is
  // still fetching App metadata. There is no installation row to revoke yet.
  const { processGitHubWebhook } = await import("../src/services/github-webhooks.js");
  beforeDetails = async () => {
    assert.equal((await pool!.query("SELECT 1 FROM github_installations")).rowCount, 0);
    await processGitHubWebhook({ event: "github_app_authorization", action: "revoked",
      deliveryId: "delayed-first-callback", payload: { sender: { id: 789 } } });
  };
  const delayed = await callback((await start()).searchParams.get("state")!);
  assert.equal(delayed.searchParams.get("onboarding_reason"), "github_user_cannot_access_installation");
  assert.equal((await pool.query("SELECT 1 FROM github_installations")).rowCount, 0);
  assert.equal((await pool.query("SELECT verification_id FROM github_identities")).rows[0].verification_id, null);
  beforeDetails = undefined;
  details = exchanges = 0;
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
  await reset(); contents = "read"; push = false;
  assert.equal((await callback((await start()).searchParams.get("state")!)).searchParams.get("onboarding_status"), "setting_up");
  assert.equal((await pool.query("SELECT user_permission FROM github_installations WHERE status='active'")).rows[0].user_permission, "read");
  await reset(); visible = false; contents = "write";
  assert.equal((await callback((await start()).searchParams.get("state")!)).searchParams.get("onboarding_reason"), "no_authorized_repositories");
  visible = true; push = true;
  for (const [scenario, expected] of [["suspended", "installation_suspended"], ["permission", "missing_contents_read_permission"], ["repositories", "select_exactly_one_repository"]]) {
    await reset(); suspended = scenario === "suspended"; contents = scenario === "permission" ? "none" : "write"; repositoryCount = scenario === "repositories" ? 2 : 1;
    const current = (await start()).searchParams.get("state")!;
    assert.equal((await callback(current)).searchParams.get("onboarding_reason"), expected);
  }
  const { fetchUserInstallationIds, selectUserInstallation } = await import("../src/services/github.js");
  installations = [...Array.from({ length: 100 }, (_, id) => ({ id: id + 1000, app_id: 999 })), { id: 456, app_id: 123 }];
  listPages = [];
  assert.deepEqual(await fetchUserInstallationIds("synthetic-token"), [456]);
  assert.deepEqual(listPages, [1, 2]);
  assert.throws(() => selectUserInstallation([456], 999), /github_user_cannot_access_installation/);
  // The installation and repository can change independently. All GitHub
  // identities in this fixture see the same synthetic repositories.
  function targetRepository(installation: number, repository: number) {
    installations = [{ id: installation, app_id: 123 }];
    installationId = installation;
    repoId = repository;
    repositoryCount = 1;
    suspended = false;
    contents = "write";
    visible = push = true;
  }
  async function connect(owner = "owner", mode = "reconnect") {
    const next = await start(mode, owner);
    const result = await callback(next.searchParams.get("state")!, owner, mode === "install" ? `&installation_id=${installationId}` : "");
    return result.searchParams.get("onboarding_reason");
  }
  targetRepository(456, 900);
  assert.equal(await connect(), "repository_selected");
  const original = await selection();
  assert.equal(original.integration_status, "setting_up");
  assert.ok(original.attempt);
  for (const mode of ["install", "reconnect"]) {
    assert.equal(await connect("other", mode), "github_repository_in_use");
    const denied = await selection("other");
    assert.equal(denied.integration_status, "failed");
    assert.equal(denied.integration_status_reason, "github_repository_in_use");
    assert.equal(denied.repository_id, null);
    assert.equal((await pool.query("SELECT 1 FROM github_installations WHERE workspace_id=$1", [denied.id])).rowCount, 0);
    assert.deepEqual(await selection(), original);
  }
  // An installation is not an ownership key. A second repository under the
  // same installation and full name can belong to a different workspace.
  targetRepository(456, 905);
  assert.equal(await connect("other"), "repository_selected");

  // App uninstall leaves a saved configuration and a reservation for 900.
  // Simulate an existing credential to exercise atomic grant retirement.
  await pool.query(`UPDATE workspace_ledger_configs SET beancount_entry_path='main.bean',
    setup_status='completed', validated_at=now(), validated_head_sha=repeat('a',40),
    validation_status='valid' WHERE workspace_id=$1`, [original.id]);
  await pool.query("UPDATE workspace_ledger_configs SET read_revision='old-read' WHERE workspace_id=$1", [original.id]);
  await pool.query("UPDATE workspaces SET integration_status='revoked' WHERE id=$1", [original.id]);
  await pool.query("UPDATE github_installations SET status='deleted' WHERE workspace_id=$1", [original.id]);
  await pool.query(`INSERT INTO "oauthResource" (id, identifier, name, disabled)
    VALUES ('legacy-resource', 'https://mcp.invalid/legacy', 'fixture', false)`);
  await pool.query(`INSERT INTO mcp_connections (id,user_id,workspace_id,repository_id,branch,config_revision,resource)
    VALUES ('legacy-connection','owner',$1,$2,'main','old-read','https://mcp.invalid/legacy')`, [original.id, original.repository_id]);
  const credentialStatus = async () => (await pool!.query("SELECT status FROM mcp_connections WHERE id='legacy-connection'")).rows[0].status;
  targetRepository(457, 905);
  assert.equal(await connect(), "github_repository_in_use");
  const rejected = await selection();
  assert.equal(rejected.integration_status, "failed");
  assert.equal(rejected.installation_id, "456");
  assert.equal(rejected.repository_id, original.repository_id);
  assert.equal(rejected.beancount_entry_path, "main.bean");
  assert.equal(rejected.read_revision, "old-read");
  assert.equal(rejected.attempt, original.attempt);
  assert.equal(await credentialStatus(), "active");
  const retained = (await app.inject({ method: "GET", url: "/github/status", headers })).json();
  assert.equal(retained.workspace.integration_status_reason, "github_repository_in_use");
  assert.equal(retained.ledger_snapshot.entry_path, "main.bean");
  targetRepository(457, 900);
  assert.equal(await connect("third"), "github_repository_in_use");

  // Fault after all writes except allocating the new setup attempt. Neither
  // the failed binding nor the underlying exception may cross the boundary.
  targetRepository(457, 901);
  await pool.query(`CREATE FUNCTION refuse_setup() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'private fixture failure'; END $$;
    CREATE TRIGGER reject_setup BEFORE INSERT ON ledger_setup_attempts
    FOR EACH ROW EXECUTE FUNCTION refuse_setup()`);
  assert.equal(await connect(), "github_onboarding_failed");
  await pool.query("DROP TRIGGER reject_setup ON ledger_setup_attempts; DROP FUNCTION refuse_setup()");
  const rolledBack = await selection();
  assert.equal(rolledBack.repository_id, original.repository_id);
  assert.equal(rolledBack.enabled_status, "enabled");
  assert.equal(rolledBack.attempt, original.attempt);
  assert.equal(await credentialStatus(), "active");
  assert.equal((await pool.query("SELECT 1 FROM github_installations WHERE workspace_id=$1 AND installation_id=457", [original.id])).rowCount, 0);

  // The replacement installation has a different row ID. There must still
  // be exactly one enabled repository across the entire workspace.
  assert.equal(await connect("owner", "install"), "repository_selected");
  const switched = await selection();
  assert.equal(switched.installation_id, "457");
  assert.equal(switched.repo_id, "901");
  assert.equal(switched.integration_status, "setting_up");
  assert.equal(switched.management_enabled, false);
  assert.notEqual(switched.management_version, original.management_version);
  assert.equal(switched.beancount_entry_path, null);
  assert.equal(switched.read_revision, null);
  assert.ok(switched.attempt && switched.attempt !== original.attempt);
  assert.equal((await pool.query("SELECT status FROM ledger_setup_attempts WHERE id=$1", [original.attempt])).rows[0].status, "cancelled");
  assert.equal((await pool.query("SELECT 1 FROM github_repositories WHERE workspace_id=$1 AND enabled_status='enabled'", [original.id])).rowCount, 1);
  assert.equal(await credentialStatus(), "revoked");
  assert.equal((await pool.query(`SELECT disabled FROM "oauthResource" WHERE id='legacy-resource'`)).rows[0].disabled, true);
  // An old dialog in tab A still has valid CSRF and session cookies after
  // the same user finishes switching repositories in tab B.
  const csrf = randomBytes(32).toString("hex");
  const staleReset = await app.inject({
    method: "POST", url: "/github/reset", payload: { access_id: retained.access_id },
    headers: { ...headers, origin: process.env.FRONTEND_URL, "x-csrf-token": csrf, cookie: `mcp_csrf=${csrf}` },
  });
  assert.match(retained.access_id, /^[a-f0-9]{64}$/);
  assert.equal(staleReset.statusCode, 409);
  assert.equal(staleReset.json().code, "BINDING_MISMATCH");
  assert.deepEqual(await selection(), switched);
  await processGitHubWebhook({ event: "installation", action: "deleted", deliveryId: "late-uninstall",
    payload: { installation: { id: 456 } } });
  assert.deepEqual(await selection(), switched);
  targetRepository(458, 900);
  assert.equal(await connect("third"), "repository_selected", "successful switch releases the old repo");

  // An outage is not consent to give another account the repository.
  const revision = await getWorkspaceHealthRevision(original.id);
  assert.ok(revision);
  await commitWorkspaceHealth({ workspaceId: original.id, status: "repository_access_removed", reason: "repository_access_removed", revision });
  assert.equal((await selection()).enabled_status, "removed");
  targetRepository(457, 901);
  assert.equal(await connect("other"), "github_repository_in_use");
  const stale = await getWorkspaceHealthRevision(original.id);
  assert.ok(stale);
  await reset();
  assert.equal(await getWorkspaceHealthRevision(original.id), null);
  assert.equal(await commitWorkspaceHealth({ workspaceId: original.id, status: "healthy", reason: null, revision: stale }), null);
  for (const action of ["unsuspend", "suspend", "deleted"]) {
    await processGitHubWebhook({ event: "installation", action, deliveryId: `after-reset-${action}`, payload: { installation: { id: 457 } } });
  }
  assert.equal((await selection()).integration_status, "not_connected");
  assert.equal((await selection()).enabled_status, "disabled");
  assert.equal(await connect("other"), "repository_selected", "explicit disconnect releases the old repo");
  assert.equal(await connect(), "github_repository_in_use", "an inactive snapshot is not a legacy owner");

  // Both an unconsumed browser redirect and an already verified callback
  // still waiting for GitHub are obsolete after reset or a newer redirect.
  targetRepository(459, 902);
  const oldRedirect = await start();
  const newer = await start();
  assert.equal((await callback(oldRedirect.searchParams.get("state")!)).searchParams.get("onboarding_reason"), "failed_onboarding_state");
  assert.equal((await selection()).integration_status, "installing");
  beforeDetails = async () => { await reset(); };
  assert.equal((await callback(newer.searchParams.get("state")!)).searchParams.get("onboarding_reason"), "expired_onboarding_state");
  assert.equal((await selection()).integration_status, "not_connected");
  assert.equal((await selection()).repo_id, "901");
  beforeDetails = undefined;
  const identityProof = async () => (await pool!.query("SELECT verification_id FROM github_identities WHERE user_id='owner'")).rows[0].verification_id;
  const previousProof = await identityProof();
  beforeIdentity = async () => { await reset(); };
  assert.equal(await connect(), "expired_onboarding_state");
  assert.ok(previousProof === await identityProof(), "a late identity cannot replace the current proof");
  beforeIdentity = undefined;
  let replaced: URL | undefined;
  // The old request holds a consumed state while waiting on GitHub. Its
  // deadline passes just before a second tab starts a new installation.
  const expiring = (await start()).searchParams.get("state")!;
  beforeDetails = async () => {
    const retired = await pool!.query("UPDATE onboarding_sessions SET expires_at=now()-interval '1 minute' WHERE state=$1 AND status='consumed'", [expiring]);
    assert.equal(retired.rowCount, 1);
    replaced = await start();
  };
  assert.equal((await callback(expiring)).searchParams.get("onboarding_reason"), "expired_onboarding_state");
  assert.equal((await selection()).integration_status, "installing", "an expired callback cannot fail its replacement");
  assert.ok(replaced);
  let replacement: URL | undefined;
  beforeDetails = async () => { replacement = await start(); };
  assert.equal((await callback(replaced.searchParams.get("state")!)).searchParams.get("onboarding_reason"), "expired_onboarding_state");
  beforeDetails = undefined;
  assert.equal((await selection()).integration_status, "installing");
  assert.ok(replacement);
  assert.equal((await callback(replacement.searchParams.get("state")!)).searchParams.get("onboarding_status"), "setting_up");
  assert.equal((await selection()).repo_id, "902");

  // Existing duplicate selections can be reverified in place but cannot add
  // a third owner. A released legacy selection cannot silently rejoin.
  await pool.query("UPDATE github_repositories SET repo_id=902 WHERE id=$1", [(await selection("third")).repository_id]);
  await pool.query("UPDATE workspaces SET integration_status='revoked' WHERE id=$1", [original.id]);
  assert.equal(await connect(), "repository_selected");
  assert.equal(await connect("racer-a"), "github_repository_in_use");
  await reset("third");
  assert.equal(await connect("third"), "github_repository_in_use");

  // Old builds persisted intermediate statuses. A partially completed
  // callback left by those builds must be recoverable without a DB edit.
  for (const status of ["installed_unverified", "installed_verified", "repos_selected"]) {
    await pool.query("UPDATE workspaces SET integration_status=$1 WHERE id=$2", [status, (await selection()).id]);
    assert.equal(await connect(), "repository_selected");
  }

  targetRepository(460, 903);
  const race = await Promise.all([connect("racer-a"), connect("racer-b", "install")]);
  assert.deepEqual(race.sort(), ["github_repository_in_use", "repository_selected"]);
  assert.equal((await pool.query("SELECT 1 FROM github_repositories WHERE repo_id=903 AND enabled_status='enabled'")).rowCount, 1);

  // A selected but never configured repository must be releasable in the
  // owner's browser, including after cancellation and GitHub access loss.
  const setupStatus = async (owner: string) => {
    const result = await app!.inject({ method: "GET", url: "/onboarding/status", headers: { "x-test-owner": owner } });
    assert.equal(result.statusCode, 200);
    return result.json();
  };
  const postAs = (owner: string, url: string, access_id: string, extra: Record<string, unknown> = {}) =>
    app!.inject({ method: "POST", url, payload: { access_id, ...extra },
      headers: { "x-test-owner": owner, origin: process.env.FRONTEND_URL,
        "x-csrf-token": csrf, cookie: `mcp_csrf=${csrf}` } });
  targetRepository(463, 912);
  assert.equal(await connect("donor"), "repository_selected");
  const unfinished = await setupStatus("donor");
  assert.equal(unfinished.workspace.integration_status, "setting_up");
  assert.equal(unfinished.reserved_repository.full_name, unfinished.repository.full_name);
  assert.equal((await postAs("donor", "/onboarding/cancel", unfinished.access_id)).statusCode, 200);
  const cancelled = await setupStatus("donor");
  assert.equal(cancelled.workspace.integration_status, "failed");
  assert.equal(cancelled.reserved_repository.full_name, unfinished.repository.full_name);
  assert.equal(await connect("receiver"), "github_repository_in_use");
  assert.equal((await postAs("donor", "/github/reset", unfinished.access_id)).statusCode, 409);
  assert.equal((await postAs("receiver", "/github/reset", cancelled.access_id)).statusCode, 409);
  assert.equal((await postAs("donor", "/github/reset", cancelled.access_id)).statusCode, 200);
  assert.equal((await setupStatus("donor")).reserved_repository, null);
  assert.equal(await connect("receiver"), "repository_selected");

  const receiver = await selection("receiver");
  const initialRevision = await getWorkspaceHealthRevision(receiver.id);
  assert.ok(initialRevision);
  await commitWorkspaceHealth({ workspaceId: receiver.id, revision: initialRevision,
    status: "repository_access_removed", reason: "repository_access_removed" });
  const removed = await setupStatus("receiver");
  assert.deepEqual(removed.reserved_repository, { full_name: unfinished.repository.full_name });
  assert.equal(removed.repository, null);
  assert.equal(removed.ledger_config, null);
  assert.equal(removed.setup_attempt, null);
  assert.equal((await postAs("receiver", "/onboarding/setup/preview", removed.access_id,
    { operation: "initialize_ledger", ledger_title: "Fixture" })).statusCode, 409);
  assert.equal(await connect("donor"), "github_repository_in_use");
  assert.equal((await postAs("receiver", "/github/reset", removed.access_id)).statusCode, 200);
  assert.equal(await connect("donor"), "repository_selected");
  // A verified, previously connected actor can also be revoked while the
  // replacement callback is waiting for installation metadata.
  await pool.query("UPDATE workspaces SET integration_status='revoked' WHERE id=$1", [original.id]);
  targetRepository(461, 904);
  beforeDetails = async () => {
    await processGitHubWebhook({ event: "github_app_authorization", action: "revoked",
      deliveryId: "delayed-replacement-callback", payload: { sender: { id: 789 } } });
  };
  assert.equal(await connect(), "github_user_cannot_access_installation");
  assert.equal((await selection()).repo_id, "902");
  assert.equal((await selection()).integration_status, "failed");
  assert.equal(await identityProof(), null);
  console.log("PASS: GitHub callback proof, ownership, concurrent claims, reinstallation, atomic rollback, reset, delayed deliveries and grant retirement");
} finally {
  globalThis.fetch = originalFetch;
  await app?.close(); await closePool?.(); await pool?.end();
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); await admin.end();
  await rm(temp, { recursive: true, force: true });
}
