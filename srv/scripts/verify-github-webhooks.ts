/** Isolated PostgreSQL and Fastify verification for GitHub webhook delivery. */
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

const adminUrl = process.env.GITHUB_WEBHOOK_TEST_ADMIN_URL;
if (!adminUrl) throw new Error("GITHUB_WEBHOOK_TEST_ADMIN_URL is required; refusing to use the application database");
const adminTarget = new URL(adminUrl);
if (!adminTarget.pathname.endsWith("/postgres")) throw new Error("GITHUB_WEBHOOK_TEST_ADMIN_URL must target the PostgreSQL admin database");

const admin = new pg.Pool({ connectionString: adminUrl });
const databaseName = `github_webhook_${process.pid}_${Date.now()}_${randomBytes(3).toString("hex")}`;
let databaseCreated = false;
let closeTestPool: (() => Promise<void>) | null = null;
let app: import("fastify").FastifyInstance | null = null;
const tempDir = await mkdtemp(join(tmpdir(), "github-webhook-test-"));
const privateKeyPath = join(tempDir, "app.pem");
const webhookSecret = "isolated-github-webhook-test-secret";

try {
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  databaseCreated = true;
  const target = new URL(adminUrl);
  target.pathname = `/${databaseName}`;
  process.env.DATABASE_URL = target.toString();
  process.env.NODE_ENV = "test";
  process.env.BETTER_AUTH_SECRET = "github-webhook-isolated-test-secret-0123456789";
  process.env.FRONTEND_URL = "http://localhost:5173";
  process.env.BETTER_AUTH_URL = "http://localhost:9000";
  process.env.GITHUB_APP_ID = "123456";
  process.env.GITHUB_APP_WEBHOOK_SECRET = webhookSecret;
  process.env.GITHUB_APP_INSTALL_URL = "https://github.com/apps/beanpilot/installations/new";
  process.env.GITHUB_APP_PRIVATE_KEY_PATH = privateKeyPath;
  const keyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  await writeFile(privateKeyPath, keyPair.privateKey.export({ type: "pkcs8", format: "pem" }));

  const { migrateDatabase } = await import("../src/db/migrate.js");
  await migrateDatabase();
  const { closePool, getPool } = await import("../src/db/pool.js");
  closeTestPool = closePool;
  const testPool = getPool();
  const [{ default: Fastify }, { default: webhookRoutes }, schema, { getDb }] = await Promise.all([
    import("fastify"),
    import("../src/routes/github-webhooks.js"),
    import("../src/db/schema.js"),
    import("../src/db/drizzle.js"),
  ]);

  type Scenario = "healthy" | "unavailable" | "repository_removed" | "new_branch" | "metadata_outage";
  let scenario: Scenario = "healthy";
  let nextInstallationId = 88000;
  const githubCalls: string[] = [];
  globalThis.fetch = async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    githubCalls.push(`${method} ${url.replace("https://api.github.com", "")}`);
    if (url.includes("/app/installations/") && !url.endsWith("/access_tokens")) {
      if (scenario === "unavailable") return jsonResponse(503, { message: "Service Unavailable" });
      return jsonResponse(200, {
        id: Number(url.match(/\/app\/installations\/(\d+)/)?.[1]),
        account: { id: 771, login: "webhook-fixture-org" },
        target_type: "Organization",
        repository_selection: "selected",
        permissions: { contents: "write" },
        suspended_at: null,
      });
    }
    if (url.endsWith("/access_tokens")) {
      if (scenario === "metadata_outage") return jsonResponse(503, { message: "Service Unavailable" });
      assert.deepEqual(JSON.parse(String(init?.body)), { permissions: { metadata: "read" } });
      return jsonResponse(201, { token: "fixture-installation-token", permissions: { metadata: "read" },
        expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    if (url.endsWith("/collaborators/actor/permission")) return jsonResponse(200, {
      user: { id: 772 }, permission: "write",
    });
    if (url.includes("/installation/repositories")) {
      const repositories = scenario === "repository_removed" ? [] : [
        { id: 99001, full_name: "webhook-fixture-org/ledger", owner: { login: "webhook-fixture-org" }, default_branch: scenario === "new_branch" ? "other" : "main", private: true },
        { id: 99002, full_name: "webhook-fixture-org/extra", owner: { login: "webhook-fixture-org" }, default_branch: "main", private: true },
      ];
      return jsonResponse(200, { repositories });
    }
    throw new Error(`Unexpected GitHub fixture request: ${method} ${url}`);
  };

  app = Fastify({ logger: false });
  await app.register(webhookRoutes);
  await app.ready();

  async function fixture(options: { workspaceStatus?: string; installationStatus?: "active" | "suspended" | "deleted" } = {}) {
    const userId = `webhook-owner-${randomUUID()}`;
    const workspaceId = randomUUID();
    const installationRowId = randomUUID();
    const repositoryRowId = randomUUID();
    const githubInstallationId = ++nextInstallationId;
    const db = getDb();
    await db.insert(schema.users).values({ id: userId, name: "Webhook Owner", email: `${userId}@example.invalid`, emailVerified: true });
    await db.insert(schema.workspaces).values({ id: workspaceId, name: "Webhook Workspace", integrationStatus: options.workspaceStatus ?? "ready" });
    await db.insert(schema.workspaceMembers).values({ id: randomUUID(), workspaceId, userId, role: "owner" });
    await db.insert(schema.githubIdentities).values({ id: randomUUID(), userId, githubUserId: 772, login: "actor" });
    await db.insert(schema.githubInstallations).values({
      authorizedGithubUserId: 772, userPermission: "write",
      id: installationRowId, workspaceId, installationId: githubInstallationId, githubAccountId: 771,
      githubAccountLogin: "webhook-fixture-org", targetType: "Organization", repositorySelection: "selected",
      permissions: { contents: "write" }, status: options.installationStatus ?? "active",
      suspendedAt: options.installationStatus === "suspended" ? new Date() : null,
      lastCheckStatus: options.installationStatus === "suspended" ? "suspended" : "healthy",
      lastCheckedAt: new Date(Date.now() - 60_000),
    });
    await db.insert(schema.githubRepositories).values({
      id: repositoryRowId, installationId: installationRowId, workspaceId, repoId: 99001,
      fullName: "webhook-fixture-org/ledger", owner: "webhook-fixture-org", defaultBranch: "main",
      private: true, enabledStatus: "enabled",
    });
    await db.insert(schema.workspaceLedgerConfigs).values({
      workspaceId, repositoryId: repositoryRowId, beancountEntryPath: "main.bean",
      sidecarMainPath: "data/agent_inc/main.bean", sidecarWriteDir: "data/agent_inc",
      setupStatus: "completed", validationStatus: "valid", validatedHeadSha: "a".repeat(40), validatedAt: new Date(),
    });
    return { userId, workspaceId, installationRowId, repositoryRowId, githubInstallationId };
  }

  let nextDelivery = 0;
  async function deliver(event: string, action: string, installationId: number, extra: Record<string, unknown> = {}, deliveryId?: string) {
    const body = Buffer.from(JSON.stringify({ action, installation: { id: installationId }, ...extra }));
    const signature = `sha256=${createHmac("sha256", webhookSecret).update(body).digest("hex")}`;
    return app!.inject({
      method: "POST", url: "/webhooks/github", payload: body,
      headers: { "content-type": "application/json", "x-hub-signature-256": signature, "x-github-event": event, "x-github-delivery": deliveryId ?? `aaaaaaaa-bbbb-cccc-dddd-${String(++nextDelivery).padStart(12, "0")}` },
    });
  }
  async function row<T extends Record<string, unknown>>(table: string, column: string, id: string): Promise<T> {
    const result = await testPool.query<T>(`SELECT * FROM ${table} WHERE ${column} = $1`, [id]);
    assert.equal(result.rows.length, 1);
    return result.rows[0];
  }

  // Signature verification precedes JSON parsing and rejects invalid signatures.
  const invalidSignature = await app.inject({
    method: "POST", url: "/webhooks/github", payload: Buffer.from("{}"),
    headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=" + "0".repeat(64), "x-github-event": "installation", "x-github-delivery": "aaaaaaaa-bbbb-cccc-dddd-000000000001" },
  });
  assert.equal(invalidSignature.statusCode, 401);
  const malformed = Buffer.from("{");
  const malformedResponse = await app.inject({
    method: "POST", url: "/webhooks/github", payload: malformed,
    headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", webhookSecret).update(malformed).digest("hex")}`, "x-github-event": "installation", "x-github-delivery": "aaaaaaaa-bbbb-cccc-dddd-000000000002" },
  });
  assert.equal(malformedResponse.statusCode, 400);
  const ignoredEventBody = Buffer.from("{}");
  const ignoredEvent = await app.inject({
    method: "POST", url: "/webhooks/github", payload: ignoredEventBody,
    headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", webhookSecret).update(ignoredEventBody).digest("hex")}`, "x-github-event": "push", "x-github-delivery": "aaaaaaaa-bbbb-cccc-dddd-000000000006" },
  });
  assert.equal(ignoredEvent.statusCode, 202);

  // Uninstall is idempotent and a later unsuspend cannot resurrect deletion.
  const deleted = await fixture();
  const deletionDelivery = "aaaaaaaa-bbbb-cccc-dddd-000000000003";
  assert.equal((await deliver("installation", "deleted", deleted.githubInstallationId, {}, deletionDelivery)).statusCode, 202);
  assert.equal((await deliver("installation", "deleted", deleted.githubInstallationId, {}, deletionDelivery)).statusCode, 202);
  assert.equal((await row<{ integration_status: string }>("workspaces", "id", deleted.workspaceId)).integration_status, "revoked");
  assert.equal((await row<{ status: string }>("github_installations", "id", deleted.installationRowId)).status, "deleted");
  const callsBeforeStaleUnsuspend = githubCalls.length;
  assert.equal((await deliver("installation", "unsuspend", deleted.githubInstallationId)).statusCode, 202);
  assert.equal(githubCalls.length, callsBeforeStaleUnsuspend);
  assert.equal((await row<{ integration_status: string }>("workspaces", "id", deleted.workspaceId)).integration_status, "revoked");

  // Suspension can be repeated without an invalid state transition.
  const suspended = await fixture({ workspaceStatus: "suspended", installationStatus: "suspended" });
  assert.equal((await deliver("installation", "suspend", suspended.githubInstallationId, { installation: { id: suspended.githubInstallationId, suspended_at: new Date().toISOString() } })).statusCode, 202);
  assert.equal((await row<{ integration_status: string }>("workspaces", "id", suspended.workspaceId)).integration_status, "suspended");

  // A temporarily unavailable unsuspend check remains suspended and creates one unavailable event.
  scenario = "unavailable";
  const unavailableDelivery = "aaaaaaaa-bbbb-cccc-dddd-000000000004";
  assert.equal((await deliver("installation", "unsuspend", suspended.githubInstallationId, {}, unavailableDelivery)).statusCode, 202);
  assert.equal((await deliver("installation", "unsuspend", suspended.githubInstallationId, {}, unavailableDelivery)).statusCode, 202);
  assert.equal((await row<{ integration_status: string }>("workspaces", "id", suspended.workspaceId)).integration_status, "suspended");
  assert.equal((await row<{ status: string }>("github_installations", "id", suspended.installationRowId)).status, "suspended");
  const unavailableEvents = await testPool.query<{ outcome: string; count: string }>(
    "SELECT outcome, COUNT(*)::text AS count FROM workspace_activity WHERE workspace_id = $1 AND request_id = $2 GROUP BY outcome",
    [suspended.workspaceId, unavailableDelivery],
  );
  assert.deepEqual(unavailableEvents.rows, [{ outcome: "unavailable", count: "1" }]);

  // Recovery happens only after the live installation and selected repository check succeeds.
  scenario = "healthy";
  const recoveredDelivery = "aaaaaaaa-bbbb-cccc-dddd-000000000005";
  assert.equal((await deliver("installation", "unsuspend", suspended.githubInstallationId, {}, recoveredDelivery)).statusCode, 202);
  assert.equal((await row<{ integration_status: string }>("workspaces", "id", suspended.workspaceId)).integration_status, "ready");
  assert.equal((await row<{ status: string }>("github_installations", "id", suspended.installationRowId)).status, "active");
  const recoveredEvents = await testPool.query<{ outcome: string; count: string }>(
    "SELECT outcome, COUNT(*)::text AS count FROM workspace_activity WHERE workspace_id = $1 AND request_id = $2 GROUP BY outcome",
    [suspended.workspaceId, recoveredDelivery],
  );
  assert.deepEqual(recoveredEvents.rows, [{ outcome: "recovered", count: "1" }]);

  // A stale suspend payload cannot overwrite a newer successful verification.
  const staleSuspendTime = new Date(Date.now() - 120_000).toISOString();
  assert.equal((await deliver("installation", "suspend", suspended.githubInstallationId, { installation: { id: suspended.githubInstallationId, suspended_at: staleSuspendTime } })).statusCode, 202);
  assert.equal((await row<{ integration_status: string }>("workspaces", "id", suspended.workspaceId)).integration_status, "ready");
  assert.equal((await row<{ status: string }>("github_installations", "id", suspended.installationRowId)).status, "active");

  // Added repositories stay disabled; re-add of the selected repo stays disabled
  // during the event and is enabled only by the matching live health check.
  const added = await fixture({ workspaceStatus: "revoked" });
  await testPool.query("UPDATE github_repositories SET enabled_status = 'removed' WHERE id = $1", [added.repositoryRowId]);
  const extraAdd = await deliver("installation_repositories", "added", added.githubInstallationId, { repositories_added: [{ id: 99002, full_name: "spoofed/extra", private: true }] });
  assert.equal(extraAdd.statusCode, 202);
  const extraRepository = await testPool.query<{ enabled_status: string; full_name: string }>("SELECT enabled_status, full_name FROM github_repositories WHERE workspace_id = $1 AND repo_id = 99002", [added.workspaceId]);
  assert.deepEqual(extraRepository.rows, [{ enabled_status: "disabled", full_name: "webhook-fixture-org/extra" }]);
  assert.equal((await row<{ enabled_status: string }>("github_repositories", "id", added.repositoryRowId)).enabled_status, "removed");
  const unavailableAdd = await fixture({ workspaceStatus: "revoked" });
  await testPool.query("UPDATE github_repositories SET enabled_status = 'removed' WHERE id = $1", [unavailableAdd.repositoryRowId]);
  scenario = "unavailable";
  assert.equal((await deliver("installation_repositories", "added", unavailableAdd.githubInstallationId, { repositories_added: [{ id: 99001 }] })).statusCode, 202);
  assert.equal((await row<{ enabled_status: string }>("github_repositories", "id", unavailableAdd.repositoryRowId)).enabled_status, "removed");
  assert.equal((await row<{ integration_status: string }>("workspaces", "id", unavailableAdd.workspaceId)).integration_status, "revoked");
  scenario = "healthy";
  const selectedAdd = await deliver("installation_repositories", "added", added.githubInstallationId, { repositories_added: [{ id: 99001, full_name: "spoofed/ledger", private: true }] });
  assert.equal(selectedAdd.statusCode, 202);
  assert.equal((await row<{ enabled_status: string }>("github_repositories", "id", added.repositoryRowId)).enabled_status, "enabled");
  assert.equal((await row<{ integration_status: string }>("workspaces", "id", added.workspaceId)).integration_status, "ready");

  // A regrant never replaces the branch under a previously checked entry.
  const changedBranch = await fixture({ workspaceStatus: "revoked" });
  await testPool.query("UPDATE github_repositories SET enabled_status = 'removed' WHERE id = $1", [changedBranch.repositoryRowId]);
  scenario = "new_branch";
  const changed = await deliver("installation_repositories", "added", changedBranch.githubInstallationId, {
    repositories_added: [{ id: 99001, default_branch: "other" }],
  });
  assert.equal(changed.statusCode, 202);
  const pinned = await row<{ default_branch: string; enabled_status: string }>("github_repositories", "id", changedBranch.repositoryRowId);
  assert.equal(pinned.default_branch, "main");
  assert.notEqual(pinned.enabled_status, "enabled");
  assert.equal((await row<{ integration_status: string }>("workspaces", "id", changedBranch.workspaceId)).integration_status, "revoked");
  scenario = "healthy";

  // A delayed removal is checked against current GitHub state; a confirmed removal revokes the binding.
  const staleRemoval = await fixture();
  const staleResponse = await deliver("installation_repositories", "removed", staleRemoval.githubInstallationId, { repositories_removed: [{ id: 99001 }] });
  assert.equal(staleResponse.statusCode, 202);
  assert.equal((await row<{ integration_status: string }>("workspaces", "id", staleRemoval.workspaceId)).integration_status, "ready");
  scenario = "repository_removed";
  const actualRemoval = await deliver("installation_repositories", "removed", staleRemoval.githubInstallationId, { repositories_removed: [{ id: 99001 }] });
  assert.equal(actualRemoval.statusCode, 202);
  assert.equal((await row<{ integration_status: string }>("workspaces", "id", staleRemoval.workspaceId)).integration_status, "revoked");
  assert.equal((await row<{ enabled_status: string }>("github_repositories", "id", staleRemoval.repositoryRowId)).enabled_status, "removed");

  // A metadata outage after a removal must invalidate cached authority.
  const outage = await fixture({});
  const { getRepositoryAuthorizationRevision } = await import("../src/db/github.js");
  const authorization = () => getRepositoryAuthorizationRevision(outage.workspaceId, outage.githubInstallationId, 99001);
  assert(await authorization());
  scenario = "metadata_outage";
  const failedLookup = await deliver("installation_repositories", "removed", outage.githubInstallationId,
    { repositories_removed: [{ id: 99001 }] });
  assert.equal(failedLookup.statusCode, 202);
  assert.equal((await row<{ last_check_status: string }>("github_installations", "id", outage.installationRowId)).last_check_status, "unavailable");
  assert.equal(await authorization(), null);
  scenario = "healthy";

  // Unexpected workspace lifecycle states remain safe and do not throw.
  const failed = await fixture({ workspaceStatus: "failed" });
  assert.equal((await deliver("installation", "deleted", failed.githubInstallationId)).statusCode, 202);
  assert.equal((await row<{ integration_status: string }>("workspaces", "id", failed.workspaceId)).integration_status, "revoked");

  await app.close();
  app = null;
  console.log("GitHub webhook integration checks passed: raw signature and malformed body rejection, uninstall/suspend idempotency, unavailable and healthy unsuspend, stale deliveries, repository add/remove verification, and guarded workspace transitions.");
} finally {
  if (app) await app.close();
  if (closeTestPool) await closeTestPool();
  if (databaseCreated) await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await admin.end();
  await rm(tempDir, { recursive: true, force: true });
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
