/** Isolated PostgreSQL test for workspace activity ownership, dedupe and retention. */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";

const adminUrl = process.env.WORKSPACE_ACTIVITY_TEST_ADMIN_URL;
if (!adminUrl) throw new Error("WORKSPACE_ACTIVITY_TEST_ADMIN_URL is required; refusing to use the application database");

const admin = new pg.Pool({ connectionString: adminUrl });
const databaseName = `workspace_activity_${process.pid}_${Date.now()}_${randomBytes(3).toString("hex")}`;
let testPool: pg.Pool | null = null;
let closeTestPool: (() => Promise<void>) | null = null;
let databaseCreated = false;

try {
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  databaseCreated = true;
  const target = new URL(adminUrl);
  target.pathname = `/${databaseName}`;
  process.env.DATABASE_URL = target.toString();
  process.env.FRONTEND_URL = "http://localhost:3000";
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
  process.env.MCP_PUBLIC_BASE_URL = "http://localhost:3000/api/mcp";
  testPool = new pg.Pool({ connectionString: target.toString() });
  await testPool.query(`CREATE TABLE workspace_activity (
    id UUID PRIMARY KEY,
    event_key TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    event_type TEXT NOT NULL CHECK (event_type IN ('github_check','mcp_connection','publication','ledger_access')),
    outcome TEXT NOT NULL CHECK (outcome IN ('healthy','recovered','app_removed','suspended','access_removed','unavailable','connected','revoked','published','disabled','installed','adopted','read_only')),
    request_id TEXT,
    reference_id TEXT,
    revision TEXT,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);

  const { closePool } = await import("../src/db/pool.js");
  closeTestPool = closePool;
  const { listWorkspaceActivity, pruneExpiredWorkspaceActivity, recordWorkspaceActivity } = await import("../src/db/workspace-activity.js");
  const workspaceId = randomUUID();
  const actionId = randomUUID();
  const base = {
    eventKey: `publication.chat:${actionId}`,
    userId: "owner-a",
    workspaceId,
    type: "publication" as const,
    outcome: "published" as const,
    requestId: "request-abc123",
    referenceId: "account@example.com",
    revision: "not-a-commit-sha",
  };
  await recordWorkspaceActivity(base);
  await recordWorkspaceActivity(base);
  const ownerRows = await listWorkspaceActivity("owner-a", workspaceId);
  assert.equal(ownerRows.length, 1, "stable event key deduplicates retry");
  assert.equal(ownerRows[0]?.reference_id, null, "email-like references are discarded");
  assert.equal(ownerRows[0]?.revision, null, "unstructured revisions are discarded");
  assert.equal((await listWorkspaceActivity("owner-b", workspaceId)).length, 0, "other owners cannot read rows");
  assert.equal((await listWorkspaceActivity("owner-a", randomUUID())).length, 0, "other workspaces cannot read rows");

  await recordWorkspaceActivity({ ...base, eventKey: "ledger.access:" + randomUUID(), type: "ledger_access", outcome: "disabled" });
  assert((await listWorkspaceActivity("owner-a", workspaceId)).some(row => row.outcome === "disabled"));

  // Old deployments recorded every probe. Filter them before the page limit.
  for (const outcome of [...Array(24).fill("healthy"), "unavailable", "unavailable", "recovered"]) {
    await recordWorkspaceActivity({ ...base, eventKey: `github.check:${randomUUID()}`, type: "github_check", outcome });
  }
  assert.deepEqual((await listWorkspaceActivity("owner-a", workspaceId, 4)).map(row => row.outcome),
    ["recovered", "unavailable", "disabled", "published"]);

  for (let i = 0; i < 102; i += 1) {
    await recordWorkspaceActivity({
      ...base,
      eventKey: `mcp.connection.created:${randomUUID()}`,
      type: "mcp_connection",
      outcome: "connected",
      referenceId: randomUUID(),
      revision: null,
    });
  }
  const retained = await listWorkspaceActivity("owner-a", workspaceId, 20);
  const count = await testPool.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM workspace_activity WHERE workspace_id = $1", [workspaceId]);
  assert.equal(Number(count.rows[0]?.count), 100, "retention keeps at most 100 rows per workspace");
  assert.equal(retained.length, 20, "API page size is bounded to 20 rows");

  await testPool.query("UPDATE workspace_activity SET occurred_at = NOW() - INTERVAL '91 days' WHERE workspace_id = $1", [workspaceId]);
  assert.equal((await listWorkspaceActivity("owner-a", workspaceId)).length, 0, "expired rows are hidden without a new event");
  await pruneExpiredWorkspaceActivity();
  const afterScheduledCleanup = await testPool.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM workspace_activity WHERE workspace_id = $1", [workspaceId]);
  assert.equal(Number(afterScheduledCleanup.rows[0]?.count), 0, "maintenance deletes expired rows for quiet workspaces");
  await recordWorkspaceActivity({ ...base, eventKey: `github.check:${randomUUID()}`, type: "github_check", outcome: "healthy" });
  const afterAgeCleanup = await testPool.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM workspace_activity WHERE workspace_id = $1", [workspaceId]);
  assert.equal(Number(afterAgeCleanup.rows[0]?.count), 1, "retention removes rows older than 90 days");
} finally {
  if (closeTestPool) await closeTestPool();
  if (testPool) await testPool.end();
  if (databaseCreated) await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await admin.end();
}

console.log("Workspace activity owner isolation, idempotence, redaction and retention verified.");
