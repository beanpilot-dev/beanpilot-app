/** Isolated PostgreSQL and Fastify verification for GitHub health recovery. */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

const adminUrl = process.env.GITHUB_HEALTH_TEST_ADMIN_URL;
if (!adminUrl) throw new Error("GITHUB_HEALTH_TEST_ADMIN_URL is required; refusing to use the application database");
const adminTarget = new URL(adminUrl);
if (!adminTarget.pathname.endsWith("/postgres")) {
  throw new Error("GITHUB_HEALTH_TEST_ADMIN_URL must target the PostgreSQL admin database");
}

const admin = new pg.Pool({ connectionString: adminUrl });
const databaseName = `github_health_${process.pid}_${Date.now()}_${randomBytes(3).toString("hex")}`;
let databaseCreated = false;
let closeTestPool: (() => Promise<void>) | null = null;
let testPool: pg.Pool | null = null;
let app: import("fastify").FastifyInstance | null = null;
const tempDir = await mkdtemp(join(tmpdir(), "github-health-test-"));
const privateKeyPath = join(tempDir, "app.pem");

try {
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  databaseCreated = true;
  const target = new URL(adminUrl);
  target.pathname = `/${databaseName}`;
  process.env.DATABASE_URL = target.toString();
  process.env.NODE_ENV = "test";
  process.env.BETTER_AUTH_SECRET = "github-health-isolated-test-secret-0123456789";
  process.env.FRONTEND_URL = "http://app.example.test:3000";
  process.env.BETTER_AUTH_URL = process.env.FRONTEND_URL;
  process.env.MCP_PUBLIC_BASE_URL = process.env.FRONTEND_URL + "/api/mcp";
  process.env.ALLOW_INSECURE_HTTP = "true";
  process.env.MCP_ALLOW_INSECURE_HTTP = "true";
  process.env.GITHUB_APP_ID = "123456";
  process.env.MCP_ENABLED = "true";
  process.env.GITHUB_APP_INSTALL_URL = "https://github.com/apps/beanpilot/installations/new";
  process.env.GITHUB_APP_PRIVATE_KEY_PATH = privateKeyPath;
  const keyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  await writeFile(privateKeyPath, keyPair.privateKey.export({ type: "pkcs8", format: "pem" }));

  const { migrateDatabase } = await import("../src/db/migrate.js");
  await migrateDatabase();
  const { closePool, getPool } = await import("../src/db/pool.js");
  closeTestPool = closePool;
  testPool = getPool();
  const [{ default: Fastify }, { default: githubRoutes }, { default: mcpRoutes }, { auth }, schema, { getDb }] = await Promise.all([
    import("fastify"),
    import("../src/routes/github.js"),
    import("../src/routes/mcp-connections.js"),
    import("../src/lib/auth.js"),
    import("../src/db/schema.js"),
    import("../src/db/drizzle.js"),
  ]);
  const authenticatedUser = {
    id: "health-owner-placeholder",
    email: "health-owner@example.invalid",
    name: "Health Owner",
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const api = auth.api as unknown as { getSession: (input: unknown) => Promise<unknown> };
  api.getSession = async () => ({ user: authenticatedUser, session: { id: "health-session", userId: authenticatedUser.id, expiresAt: new Date(Date.now() + 60_000) } });

  type Scenario = "healthy" | "app_removed" | "suspended" | "repository_removed" | "transient";
  let scenario: Scenario = "healthy";
  let mockInstallationId = 88001;
  let mockRepositoryId = 99001;
  let githubCalls: string[] = [];
  globalThis.fetch = async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    githubCalls.push(`${method} ${url.replace("https://api.github.com", "")}`);
    if (url.includes("/app/installations/") && !url.endsWith("/access_tokens")) {
      if (scenario === "app_removed") return jsonResponse(404, { message: "Not Found" });
      if (scenario === "transient") return jsonResponse(503, { message: "Service Unavailable" });
      return jsonResponse(200, {
        id: mockInstallationId,
        account: { id: 771, login: "health-fixture-org" },
        target_type: "Organization",
        repository_selection: "selected",
        permissions: { contents: "write" },
        suspended_at: scenario === "suspended" ? "2026-09-29T00:00:00Z" : null,
      });
    }
    if (url.endsWith("/access_tokens")) {
      return jsonResponse(201, { token: "fixture-installation-token", permissions: { contents: "write" }, repositories: [{ id: mockRepositoryId }] });
    }
    if (url.includes("/installation/repositories")) {
      const repositories = scenario === "repository_removed" ? [] : [{
        id: mockRepositoryId,
        full_name: "health-fixture-org/ledger",
        owner: { login: "health-fixture-org" },
        default_branch: "main",
        private: true,
      }];
      return jsonResponse(200, { repositories });
    }
    throw new Error(`Unexpected GitHub fixture request: ${method} ${url}`);
  };

  app = Fastify({ logger: false });
  await app.register(githubRoutes);
  await app.register(mcpRoutes);
  await app.ready();

  const ownerId = () => `owner-${randomUUID()}`;
  async function createReadyFixture(options: { status?: string; checked?: string; mcp?: boolean } = {}) {
    const userId = ownerId();
    const workspaceId = randomUUID();
    const installRowId = randomUUID();
    const repositoryRowId = randomUUID();
    const db = getDb();
    await db.insert(schema.users).values({ id: userId, name: "Fixture Owner", email: `${userId}@example.invalid`, emailVerified: true });
    await db.insert(schema.workspaces).values({ id: workspaceId, name: "Fixture Workspace", integrationStatus: options.status ?? "ready" });
    await db.insert(schema.workspaceMembers).values({ id: randomUUID(), workspaceId, userId, role: "owner" });
    await db.insert(schema.githubInstallations).values({
      id: installRowId, workspaceId, installationId: 88001, githubAccountId: 771,
      githubAccountLogin: "health-fixture-org", targetType: "Organization", repositorySelection: "selected",
      permissions: { contents: "write" }, status: "active", lastCheckStatus: options.checked ?? "healthy",
      lastCheckedAt: new Date(Date.now() - 10 * 60_000),
    });
    await db.insert(schema.githubRepositories).values({
      id: repositoryRowId, installationId: installRowId, workspaceId, repoId: 99001,
      fullName: "health-fixture-org/ledger", owner: "health-fixture-org", defaultBranch: "main",
      private: true, enabledStatus: "enabled",
    });
    await db.insert(schema.workspaceLedgerConfigs).values({
      workspaceId, repositoryId: repositoryRowId, beancountEntryPath: "main.bean",
      sidecarMainPath: "data/agent_inc/main.bean", sidecarWriteDir: "data/agent_inc",
      setupStatus: "completed", validationStatus: "valid", validatedHeadSha: "a".repeat(40), validatedAt: new Date(),
    });
    let resource: string | null = null;
    let connectionId: string | null = null;
    let developerTokenId: string | null = null;
    if (options.mcp) {
      resource = `https://mcp.invalid/${randomUUID()}`;
      connectionId = randomUUID();
      const config = await db.query.workspaceLedgerConfigs.findFirst({ where: (row, { eq }) => eq(row.workspaceId, workspaceId) });
      assert(config);
      await testPool!.query(
        `INSERT INTO "oauthResource" (id, identifier, name, disabled) VALUES ($1, $2, $3, FALSE)`,
        [randomUUID(), resource, "GitHub health fixture resource"],
      );
      await db.insert(schema.mcpConnections).values({
        id: connectionId, userId, workspaceId, repositoryId: repositoryRowId,
        branch: "main", configRevision: `${config.updatedAt.toISOString()}:${config.validatedHeadSha ?? ""}`, resource,
        status: "active",
      });
      developerTokenId = randomUUID();
      await db.insert(schema.mcpDeveloperTokens).values({
        id: developerTokenId,
        connectionId,
        tokenHash: createHash("sha256").update(`fixture-token-${developerTokenId}`).digest("hex"),
        tokenPrefix: "bp_dev_fixture",
        scopes: ["ledger:read"],
        expiresAt: new Date(Date.now() + 60 * 60_000),
      });
    }
    return { userId, workspaceId, repositoryRowId, resource, connectionId, developerTokenId };
  }

  async function installIdentity(userId: string): Promise<void> {
    authenticatedUser.id = userId;
  }

  const csrf = `csrf-${randomBytes(24).toString("hex")}`;
  const browserHeaders = {
    origin: process.env.FRONTEND_URL,
    cookie: `mcp_csrf=${csrf}`,
    "x-csrf-token": csrf,
  };
  async function recheck(userId: string) {
    await installIdentity(userId);
    return app!.inject({ method: "POST", url: "/github/recheck", headers: browserHeaders });
  }
  async function rowStatus(sql: string, id: string): Promise<string> {
    const result = await testPool!.query<{ status: string }>(sql, [id]);
    return result.rows[0]?.status ?? "missing";
  }

  // A direct developer-token request must pass the same live binding gate as
  // MCP use, even when the persisted connection row is still active.
  const tokenBlocked = await createReadyFixture({ mcp: true });
  await installIdentity(tokenBlocked.userId);
  scenario = "app_removed";
  assert(tokenBlocked.connectionId);
  const deniedToken = await app.inject({
    method: "POST", url: `/mcp/connections/${tokenBlocked.connectionId}/developer-token`,
    headers: browserHeaders,
  });
  assert.equal(deniedToken.statusCode, 409, deniedToken.body);
  const tokens = await testPool.query(
    "SELECT id, revoked_at IS NOT NULL AS revoked FROM mcp_developer_tokens WHERE connection_id = $1",
    [tokenBlocked.connectionId],
  );
  assert.deepEqual(tokens.rows, [{ id: tokenBlocked.developerTokenId, revoked: true }]);

  const tokenAllowed = await createReadyFixture({ mcp: true });
  await installIdentity(tokenAllowed.userId);
  scenario = "healthy";
  assert(tokenAllowed.connectionId);
  const issuedToken = await app.inject({
    method: "POST", url: `/mcp/connections/${tokenAllowed.connectionId}/developer-token`,
    headers: browserHeaders,
  });
  assert.equal(issuedToken.statusCode, 201, issuedToken.body);
  assert.equal(typeof issuedToken.json().token, "string");

  // Healthy GitHub access alone does not make the private runtime or the
  // encrypted proposal lifecycle available to a hosted MCP client.
  const { config } = await import("../src/config.js");
  const runtimeSecret = config.ledgerRuntimeSecret;
  const key = process.env.MCP_PROPOSAL_ENCRYPTION_KEY;
  try {
    Object.assign(config, { ledgerRuntimeSecret: "" });
    const unavailable = (await app.inject({ method: "GET", url: "/mcp/ledger" })).json();
    assert.equal(unavailable.status, "unavailable");
    assert.equal(unavailable.binding.source_id, tokenAllowed.repositoryRowId);
    assert.deepEqual(unavailable.capabilities, { developer_token: false, oauth: false, scopes: [], tools: [] });
    Object.assign(config, { ledgerRuntimeSecret: randomBytes(32).toString("hex") });
    process.env.MCP_PROPOSAL_ENCRYPTION_KEY = "";
    const readOnly = (await app.inject({ method: "GET", url: "/mcp/ledger" })).json();
    assert.equal(readOnly.status, "ready");
    assert.deepEqual(readOnly.capabilities.scopes, ["ledger:read"]);
    assert.deepEqual(readOnly.capabilities.tools, ["ledger_status", "ledger_accounts", "ledger_transactions", "ledger_transaction_get", "ledger_report"]);
    process.env.MCP_PROPOSAL_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    const configured = (await app.inject({ method: "GET", url: "/mcp/ledger" })).json();
    assert(configured.capabilities.tools.includes("prepare_change_set"));
    assert.deepEqual(configured.capabilities.scopes, ["ledger:read", "ledger:propose", "ledger:execute"]);
  } finally {
    Object.assign(config, { ledgerRuntimeSecret: runtimeSecret });
    if (key === undefined) delete process.env.MCP_PROPOSAL_ENCRYPTION_KEY;
    else process.env.MCP_PROPOSAL_ENCRYPTION_KEY = key;
  }

  // Persisted ready + removed App: status performs an on-demand check and invalidates MCP.
  const uninstalled = await createReadyFixture({ mcp: true });
  await installIdentity(uninstalled.userId);
  scenario = "app_removed";
  githubCalls = [];
  const statusResponse = await app.inject({ method: "GET", url: "/github/status" });
  assert.equal(statusResponse.statusCode, 200, statusResponse.body);
  const statusPayload = statusResponse.json();
  assert.equal(statusPayload.github_check.status, "app_removed");
  assert.equal(statusPayload.workspace.integration_status, "revoked");
  assert.equal(statusPayload.ledger_snapshot.setup_status, "completed");
  assert.equal(statusPayload.manage_url, "https://github.com/organizations/health-fixture-org/settings/installations/88001");
  assert.equal(await rowStatus("SELECT integration_status AS status FROM workspaces WHERE id = $1", uninstalled.workspaceId), "revoked");
  assert.equal(await rowStatus("SELECT status FROM mcp_connections WHERE workspace_id = $1", uninstalled.workspaceId), "revoked");
  assert.equal((await testPool.query<{ disabled: boolean }>(`SELECT disabled FROM "oauthResource" WHERE identifier = $1`, [uninstalled.resource])).rows[0]?.disabled, true);
  assert(githubCalls.some((call) => call.startsWith("GET /app/installations/88001")));

  // A removed selected numeric repository revokes the binding and its MCP connection.
  const removedRepo = await createReadyFixture({ mcp: true });
  scenario = "repository_removed";
  const removedResponse = await recheck(removedRepo.userId);
  assert.equal(removedResponse.statusCode, 200);
  assert.equal(removedResponse.json().github_check.status, "repository_access_removed");
  assert.equal(await rowStatus("SELECT integration_status AS status FROM workspaces WHERE id = $1", removedRepo.workspaceId), "revoked");
  assert.equal(await rowStatus("SELECT enabled_status AS status FROM github_repositories WHERE id = $1", removedRepo.repositoryRowId), "removed");
  assert.equal(await rowStatus("SELECT status FROM mcp_connections WHERE workspace_id = $1", removedRepo.workspaceId), "revoked");
  assert.equal((await testPool.query<{ disabled: boolean }>(`SELECT disabled FROM "oauthResource" WHERE identifier = $1`, [removedRepo.resource])).rows[0]?.disabled, true);

  // Suspension is reported separately and preserves the selected repository record.
  const suspended = await createReadyFixture({ mcp: true });
  scenario = "suspended";
  const suspendedResponse = await recheck(suspended.userId);
  assert.equal(suspendedResponse.json().github_check.status, "suspended");
  assert.equal(await rowStatus("SELECT integration_status AS status FROM workspaces WHERE id = $1", suspended.workspaceId), "suspended");
  assert.equal(await rowStatus("SELECT status FROM mcp_connections WHERE workspace_id = $1", suspended.workspaceId), "revoked");
  assert.equal((await testPool.query<{ disabled: boolean }>(`SELECT disabled FROM "oauthResource" WHERE identifier = $1`, [suspended.resource])).rows[0]?.disabled, true);

  // Same-installation regrant restores ready only after the existing completed/valid ledger snapshot is verified.
  scenario = "repository_removed";
  assert.equal((await recheck(removedRepo.userId)).json().github_check.status, "repository_access_removed");
  scenario = "healthy";
  const regrantResponse = await recheck(removedRepo.userId);
  assert.equal(regrantResponse.json().github_check.status, "healthy");
  assert.equal(regrantResponse.json().workspace.integration_status, "ready");
  assert.equal(await rowStatus("SELECT enabled_status AS status FROM github_repositories WHERE id = $1", removedRepo.repositoryRowId), "enabled");

  // A replacement binding stays revoked until setup and validation cover its own repository.
  const replacement = await createReadyFixture({ status: "revoked" });
  const replacementInstallationRowId = randomUUID();
  const replacementRepositoryRowId = randomUUID();
  const db = getDb();
  await testPool.query(`UPDATE github_repositories SET enabled_status = 'removed' WHERE id = $1`, [replacement.repositoryRowId]);
  await db.insert(schema.githubInstallations).values({
    id: replacementInstallationRowId, workspaceId: replacement.workspaceId, installationId: 88002,
    githubAccountId: 772, githubAccountLogin: "replacement-fixture-org", targetType: "Organization",
    repositorySelection: "selected", permissions: { contents: "write" }, status: "active",
    lastCheckStatus: "unchecked",
  });
  await db.insert(schema.githubRepositories).values({
    id: replacementRepositoryRowId, installationId: replacementInstallationRowId,
    workspaceId: replacement.workspaceId, repoId: 99002,
    fullName: "replacement-fixture-org/ledger", owner: "replacement-fixture-org",
    defaultBranch: "main", private: true, enabledStatus: "enabled",
  });
  await testPool.query(
    `UPDATE workspace_ledger_configs SET repository_id = $1, setup_status = 'active', validation_status = NULL, validated_head_sha = NULL, validated_at = NULL WHERE workspace_id = $2`,
    [replacementRepositoryRowId, replacement.workspaceId],
  );
  mockInstallationId = 88002;
  mockRepositoryId = 99002;
  scenario = "healthy";
  const replacementResponse = await recheck(replacement.userId);
  assert.equal(replacementResponse.json().github_check.status, "healthy");
  assert.equal(replacementResponse.json().workspace.integration_status, "revoked");
  assert.equal(replacementResponse.json().ledger_snapshot.setup_status, "active");
  mockInstallationId = 88001;
  mockRepositoryId = 99001;

  // Transient GitHub outage stays unavailable and does not falsely revoke ready or MCP access.
  const transient = await createReadyFixture({ mcp: true });
  scenario = "transient";
  const transientResponse = await recheck(transient.userId);
  assert.equal(transientResponse.json().github_check.status, "unavailable");
  assert.equal(transientResponse.json().workspace.integration_status, "ready");
  assert.equal(await rowStatus("SELECT status FROM mcp_connections WHERE workspace_id = $1", transient.workspaceId), "active");
  const { resolveWorkspaceStorage } = await import("../src/services/workspace-storage.js");
  const { requireOwnerWorkspace } = await import("../src/db/workspaces.js");
  async function resolveAccountStorage(userId: string) {
    const storage = await resolveWorkspaceStorage(await requireOwnerWorkspace(userId), { userId });
    assert.ok(storage?.kind === "github");
    return storage;
  }
  githubCalls = [];
  assert.equal(await (await resolveAccountStorage(transient.userId)).acquireRepository(), null, "unknown live health must fail closed for repository token access");
  assert.equal(githubCalls.filter((call) => call.includes("/access_tokens")).length, 0);

  // CSRF guard rejects cross-site/missing-token browser mutations before checking GitHub.
  const csrfFixture = await createReadyFixture();
  scenario = "healthy";
  await installIdentity(csrfFixture.userId);
  const beforeCsrf = githubCalls.length;
  const beforeUntrustedOrigin = githubCalls.length;
  const untrustedOrigin = await app.inject({ method: "POST", url: "/github/recheck", headers: { ...browserHeaders, origin: "http://untrusted.example" } });
  assert.equal(untrustedOrigin.statusCode, 403);
  assert.equal(untrustedOrigin.json().code, "csrf_origin_invalid");
  assert.equal(githubCalls.length, beforeUntrustedOrigin, "untrusted origins must be rejected before outbound GitHub calls");
  const csrfResponse = await app.inject({ method: "POST", url: "/github/recheck", headers: { origin: process.env.FRONTEND_URL } });
  assert.equal(csrfResponse.statusCode, 403);
  assert.equal(csrfResponse.json().code, "csrf_token_invalid");
  assert.equal(githubCalls.length, beforeCsrf, "CSRF rejection must happen before outbound GitHub calls");

  // Workspace reset retains the inactive ledger snapshot while revoking every
  // MCP credential and permitting a fresh GitHub onboarding flow.
  const reset = await createReadyFixture({ mcp: true });
  assert(reset.connectionId && reset.developerTokenId && reset.resource);
  await installIdentity(reset.userId);
  scenario = "healthy";
  const beforeReset = githubCalls.length;
  const resetResponse = await app.inject({ method: "POST", url: "/github/reset", headers: browserHeaders });
  assert.equal(resetResponse.statusCode, 200, resetResponse.body);
  assert.equal(resetResponse.json().reset, true);
  assert.equal(await rowStatus("SELECT integration_status AS status FROM workspaces WHERE id = $1", reset.workspaceId), "not_connected");
  assert.equal(await rowStatus("SELECT enabled_status AS status FROM github_repositories WHERE id = $1", reset.repositoryRowId), "disabled");
  assert.equal(await rowStatus("SELECT status FROM mcp_connections WHERE id = $1", reset.connectionId), "revoked");
  assert.equal((await testPool.query<{ revoked: boolean }>("SELECT revoked_at IS NOT NULL AS revoked FROM mcp_developer_tokens WHERE id = $1", [reset.developerTokenId])).rows[0]?.revoked, true);
  assert.equal((await testPool.query<{ disabled: boolean }>(`SELECT disabled FROM "oauthResource" WHERE identifier = $1`, [reset.resource])).rows[0]?.disabled, true);
  const retainedSnapshot = (await testPool.query<{ setup_status: string; entry_path: string | null; validation_status: string | null }>(
    "SELECT setup_status, beancount_entry_path AS entry_path, validation_status FROM workspace_ledger_configs WHERE workspace_id = $1",
    [reset.workspaceId],
  )).rows[0];
  assert.deepEqual(retainedSnapshot, { setup_status: "completed", entry_path: "main.bean", validation_status: "valid" });
  const disconnectedStatus = await app.inject({ method: "GET", url: "/github/status" });
  assert.equal(disconnectedStatus.statusCode, 200);
  assert.equal(disconnectedStatus.json().workspace.integration_status, "not_connected");
  assert.equal(disconnectedStatus.json().github_check.status, "unchecked");
  assert.equal(disconnectedStatus.json().ledger_snapshot.setup_status, "completed");
  assert.equal(githubCalls.length, beforeReset, "disconnected status reads must not recheck or reactivate the binding");
  const repeatedReset = await app.inject({ method: "POST", url: "/github/reset", headers: browserHeaders });
  assert.equal(repeatedReset.statusCode, 200, repeatedReset.body);
  assert.equal(await rowStatus("SELECT integration_status AS status FROM workspaces WHERE id = $1", reset.workspaceId), "not_connected");
  const resetConnect = await app.inject({ method: "GET", url: "/github/connect", headers: { accept: "application/json" } });
  assert.equal(resetConnect.statusCode, 200);
  assert.equal(resetConnect.json().status, "redirect");
  assert.equal(await rowStatus("SELECT integration_status AS status FROM workspaces WHERE id = $1", reset.workspaceId), "installing");

  const resetCsrf = await app.inject({ method: "POST", url: "/github/reset", headers: { ...browserHeaders, "x-csrf-token": "wrong" } });
  assert.equal(resetCsrf.statusCode, 403);
  assert.equal(resetCsrf.json().code, "csrf_token_invalid");

  // Another owner has no access to the first owner’s status or repository binding.
  const stranger = await createReadyFixture();
  await installIdentity(stranger.userId);
  const crossOwnerStatus = await app.inject({ method: "GET", url: "/github/status" });
  assert.equal(crossOwnerStatus.statusCode, 200);
  assert.notEqual(crossOwnerStatus.json().repository.id, statusPayload.repository.id);
  const crossOwnerRecheck = await app.inject({ method: "POST", url: "/github/recheck", headers: browserHeaders });
  assert.equal(crossOwnerRecheck.statusCode, 200);
  assert.notEqual(crossOwnerRecheck.json().repository.id, statusPayload.repository?.id);

  // An invalidated owner can start the existing backend-owned installation flow.
  await installIdentity(uninstalled.userId);
  const connectResponse = await app.inject({ method: "GET", url: "/github/connect", headers: { accept: "application/json" } });
  assert.equal(connectResponse.statusCode, 200);
  assert.equal(connectResponse.json().status, "redirect");
  assert.match(connectResponse.json().redirect_url, /^https:\/\/github\.com\/apps\/beanpilot\/installations\/new\?state=/);
  assert.equal(await rowStatus("SELECT integration_status AS status FROM workspaces WHERE id = $1", uninstalled.workspaceId), "installing");

  // Repeated checks reach GitHub again, and rate limiting blocks the ninth owner-scoped recheck.
  const repeated = await createReadyFixture();
  scenario = "healthy";
  githubCalls = [];
  assert.equal((await recheck(repeated.userId)).statusCode, 200);
  const firstCheckCount = githubCalls.length;
  assert.equal((await recheck(repeated.userId)).statusCode, 200);
  assert.equal(githubCalls.length, firstCheckCount * 2, "explicit rechecks must not reuse a stale cached success");

  const limited = await createReadyFixture();
  for (let attempt = 0; attempt < 8; attempt += 1) assert.equal((await recheck(limited.userId)).statusCode, 200);
  const limitedResponse = await recheck(limited.userId);
  assert.equal(limitedResponse.statusCode, 429);
  assert.equal(limitedResponse.json().code, "rate_limited");

  // Token minting is gated after a stale ready binding is found to be uninstalled.
  const gated = await createReadyFixture({ checked: "unchecked" });
  scenario = "app_removed";
  githubCalls = [];
  await installIdentity(gated.userId);
  assert.equal(await (await resolveAccountStorage(gated.userId)).acquireRepository(), null);
  assert.equal(githubCalls.filter((call) => call.includes("/access_tokens")).length, 0);
  assert.equal(await rowStatus("SELECT integration_status AS status FROM workspaces WHERE id = $1", gated.workspaceId), "revoked");

  // Bind paths and authorization to one repository, even if selection changes
  // between reading the ledger configuration and acquiring credentials.
  scenario = "healthy";
  const bound = await createReadyFixture();
  await installIdentity(bound.userId);
  const account = await resolveAccountStorage(bound.userId);
  assert.equal(account.repositoryId, bound.repositoryRowId);
  assert.ok(await account.acquireRepository());
  const { acquireGitHubRepository } = await import("../src/services/github.js");
  const { userId, workspaceId } = bound;
  githubCalls = [];
  assert.equal(await acquireGitHubRepository(randomUUID(), { userId, workspaceId }), null);
  assert.equal(await acquireGitHubRepository(account.repositoryId, { userId: gated.userId, workspaceId }), null);
  assert.equal(githubCalls.length, 0);

  // A background welcome task must reject a different selection or a reset
  // even if the original ready workspace and its ledger snapshot are retained.
  const github = await import("../src/db/github.js");
  const { ensureOnboardingWelcomeConversation } = await import("../src/services/onboarding-welcome.js");
  const { listRecentRuns } = await import("../src/db/agent-runs.js");
  for (const disconnect of [false, true]) {
    const fixture = await createReadyFixture();
    const workspace = await requireOwnerWorkspace(fixture.userId);
    if (disconnect) await github.resetGitHubBindingForWorkspace(workspace.id);
    const welcome = await ensureOnboardingWelcomeConversation({
      logger: app.log, userId: fixture.userId, workspace,
      requestId: randomUUID(), setupKind: "existing_ledger",
      repositoryId: disconnect ? fixture.repositoryRowId : randomUUID(),
    });
    assert.ok(welcome);
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await listRecentRuns(welcome.id))[0]?.status === "failed") break;
      await sleep(20);
    }
    assert.equal((await listRecentRuns(welcome.id))[0]?.failure_code, "REPO_AUTH_FAILED");
    assert.equal(githubCalls.length, 0);
  }

  // A transient workspace with stale GitHub rows must never inherit access.
  await testPool.query("UPDATE workspaces SET storage_kind = 'ephemeral' WHERE id = $1", [workspaceId]);
  assert.equal(await account.acquireRepository(), null);
  assert.equal(await resolveWorkspaceStorage(await requireOwnerWorkspace(userId), { userId }), null);
  assert.equal(await github.getWorkspaceHealthRevision(workspaceId), null);
  assert.equal(await github.getSelectedRepositoryForWorkspace(workspaceId), null);
  assert.equal(await github.getEnabledRepositoryForWorkspace(workspaceId), null);
  assert.equal(await github.getRepositoryAuthorizationRevision(workspaceId, 88001, 99001), null);
  assert.equal(githubCalls.length, 0);

  await app.close();
  app = null;
  console.log("GitHub health recovery integration checks passed: persisted uninstall, repository removal/regrant, suspension, transient failure, replacement-binding setup gate, owner isolation, reconnect initiation, reset credential revocation and snapshot retention, trusted/untrusted origins, CSRF, rate limit, and developer-token gating.");
} finally {
  if (app) await app.close();
  if (closeTestPool) await closeTestPool();
  try {
    if (databaseCreated) await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
  } finally {
    await admin.end();
    await rm(tempDir, { recursive: true, force: true });
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
