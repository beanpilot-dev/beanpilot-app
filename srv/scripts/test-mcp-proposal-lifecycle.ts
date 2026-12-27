/**
 * PostgreSQL lifecycle integration test.
 *
 * The test intentionally refuses DATABASE_URL and requires a separately
 * supplied admin URL. It creates a throw-away database, installs only the
 * minimal proposal schema, and drops that database in finally.
 *
 * Run with:
 *   MCP_PROPOSAL_TEST_ADMIN_URL=postgresql://... npm exec tsx scripts/test-mcp-proposal-lifecycle.ts
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";

const adminUrl = process.env.MCP_PROPOSAL_TEST_ADMIN_URL;
if (!adminUrl) throw new Error("MCP_PROPOSAL_TEST_ADMIN_URL is required; refusing to use the application database");

const admin = new pg.Pool({ connectionString: adminUrl });
const databaseName = `mcp_lifecycle_${process.pid}_${Date.now()}_${randomBytes(3).toString("hex")}`;
let testPool: pg.Pool | null = null;
let closeDatabasePool: (() => Promise<void>) | null = null;

try {
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  const target = new URL(adminUrl);
  target.pathname = `/${databaseName}`;
  process.env.DATABASE_URL = target.toString();
  process.env.MCP_PROPOSAL_ENCRYPTION_KEY = randomBytes(32).toString("base64url");
  process.env.MCP_PROPOSAL_SHARED_SECRET = randomBytes(32).toString("base64url");
  testPool = new pg.Pool({ connectionString: target.toString() });
  await installSchema(testPool);

  const { closePool } = await import("../src/db/pool.js");
  closeDatabasePool = closePool;
  const { approveProposal, claimQueuedOperation, getOperationForOwner, markDispatchStarted } = await import("../src/db/mcp-proposals.js");
  const { McpProposalError, ProposalLifecycleService } = await import("../src/services/mcp-proposals.js");
  const key = randomBytes(32);
  const owner = "user-owner";
  const other = "user-other";
  let dispatchCount = 0;
  const successful = new ProposalLifecycleService({
    encryptionKey: key,
    dispatch: async () => {
      dispatchCount += 1;
      return { outcome: "succeeded", receipt: { status: "published", commit_sha: "0123456789abcdef0123456789abcdef01234567" } };
    },
  });

  const prepared = await successful.prepare(proposalInput(owner, "target-a"));
  assert.equal((await testPool.query("SELECT id FROM workspace_activity")).rows.length, 0, "prepared proposal does not create a publication activity");
  await assert.rejects(() => successful.get(other, prepared.proposal.id), (error: unknown) => error instanceof McpProposalError && error.code === "PROPOSAL_NOT_FOUND");
  const review = await successful.get(owner, prepared.proposal.id);
  assert.deepEqual(review.review, { title: "Lunch", exact_lines: ["2026-09-13 * Lunch"] });
  assert.equal(review.target.branch, "main");

  // Concurrent browser submissions must share one operation and one dispatch.
  const concurrent = await Promise.all([
    successful.approve({ ownerUserId: owner, proposalId: prepared.proposal.id, idempotencyKey: "approval-key-a", requestId: "req-a" }),
    successful.approve({ ownerUserId: owner, proposalId: prepared.proposal.id, idempotencyKey: "approval-key-b", requestId: "req-b" }),
  ]);
  assert.equal(concurrent[0].operation.id, concurrent[1].operation.id);
  assert.equal(dispatchCount, 1);
  assert.equal(concurrent[0].operation.status, "succeeded");
  const mcpActivity = await testPool.query<{ event_key: string; revision: string }>(
    "SELECT event_key, revision FROM workspace_activity WHERE user_id = $1 AND workspace_id = $2",
    [owner, "workspace-test"],
  );
  assert.equal(mcpActivity.rows.length, 1, "confirmed successful publication records one activity");
  assert.equal(mcpActivity.rows[0]?.event_key, `publication.mcp:${concurrent[0].operation.id}`);
  assert.equal(mcpActivity.rows[0]?.revision, "0123456789abcdef0123456789abcdef01234567");

  const publishedWithoutRevision = new ProposalLifecycleService({
    encryptionKey: key,
    dispatch: async () => ({ outcome: "succeeded", receipt: { status: "published" } }),
  });
  const noRevisionProposal = await publishedWithoutRevision.prepare(proposalInput(owner, "target-no-revision"));
  const noRevisionResult = await publishedWithoutRevision.approve({ ownerUserId: owner, proposalId: noRevisionProposal.proposal.id, idempotencyKey: "no-revision-key", requestId: "no-revision-request" });
  const noRevisionActivity = await testPool.query<{ event_key: string; revision: string | null }>(
    "SELECT event_key, revision FROM workspace_activity WHERE event_key = $1",
    [`publication.mcp:${noRevisionResult.operation.id}`],
  );
  assert.equal(noRevisionActivity.rows.length, 1, "confirmed publication without a revision still records activity");
  assert.equal(noRevisionActivity.rows[0]?.revision, null, "missing revision is stored as null");

  // Simulate a crash after the approval transaction commits but before the
  // dispatcher claims work. Recovery must dispatch exactly the queued row.
  const queued = await successful.prepare(proposalInput(owner, "target-queued"));
  const queuedApproval = await approveProposal({ proposalId: queued.proposal.id, ownerUserId: owner, idempotencyKey: "queued-key", requestId: "queued-request" });
  assert.ok(queuedApproval?.operation);
  const beforeRecovery = dispatchCount;
  await successful.recoverQueued();
  assert.equal(dispatchCount, beforeRecovery + 1);
  const recoveredOperation = await getOperationForOwner(queuedApproval.operation.id, owner);
  assert.equal(recoveredOperation?.state, "succeeded");
  assert.equal((await testPool.query("SELECT id FROM workspace_activity")).rows.length, 3, "recovered confirmed publication records activity");

  // A worker crash after it marked dispatch started is not safe to republish.
  const marked = await successful.prepare(proposalInput(owner, "target-marked"));
  const markedApproval = await approveProposal({ proposalId: marked.proposal.id, ownerUserId: owner, idempotencyKey: "marked-key", requestId: "marked-request" });
  assert.ok(markedApproval?.operation);
  const claimed = await claimQueuedOperation({ operationId: markedApproval.operation.id, leaseSeconds: 1 });
  assert.ok(claimed?.leaseId);
  await markDispatchStarted(claimed.id, claimed.leaseId);
  const beforeMarkedRecovery = dispatchCount;
  await sleep(1_100);
  await successful.recoverQueued();
  assert.equal(dispatchCount, beforeMarkedRecovery);
  const markedOperation = await getOperationForOwner(markedApproval.operation.id, owner);
  assert.equal(markedOperation?.state, "reconciliation_required");
  assert.equal((await testPool.query("SELECT id FROM workspace_activity")).rows.length, 3, "ambiguous operation does not create a published activity");

  // An unknown publication outcome is never retried as a normal queued call.
  let unknownCalls = 0;
  const unknown = new ProposalLifecycleService({
    encryptionKey: key,
    dispatch: async () => {
      unknownCalls += 1;
      return { outcome: "unknown", code: "TIMEOUT" };
    },
  });
  const unknownProposal = await unknown.prepare(proposalInput(owner, "target-unknown"));
  const unknownResult = await unknown.approve({ ownerUserId: owner, proposalId: unknownProposal.proposal.id, idempotencyKey: "unknown-key", requestId: "unknown-request" });
  assert.equal(unknownResult.operation.status, "reconciliation_required");
  await unknown.recoverQueued();
  assert.equal(unknownCalls, 1);
  assert.equal((await testPool.query("SELECT id FROM workspace_activity")).rows.length, 3, "unknown publication outcome does not create an activity");

  const failed = new ProposalLifecycleService({
    encryptionKey: key,
    dispatch: async () => ({ outcome: "failed", code: "VALIDATION_FAILED" }),
  });
  const failedProposal = await failed.prepare(proposalInput(owner, "target-failed"));
  const failedResult = await failed.approve({ ownerUserId: owner, proposalId: failedProposal.proposal.id, idempotencyKey: "failed-key", requestId: "failed-request" });
  assert.equal(failedResult.operation.status, "failed");
  assert.equal((await testPool.query("SELECT id FROM workspace_activity")).rows.length, 3, "failed publication does not create an activity");

  // Setup validation's original head is not a binding for future proposals.
  // The runtime checks each proposal's own base head at publication time.
  let repeatedDispatches = 0;
  const repeated = new ProposalLifecycleService({
    encryptionKey: key,
    verifyBinding: async (envelope) => {
      assert.equal(envelope.connection_id, `connection-${owner}`);
      assert.equal(envelope.workspace_id, "workspace-test");
      assert.equal(envelope.branch, "main");
      assert.equal(envelope.config_revision, "config-v1");
    },
    dispatch: async () => {
      repeatedDispatches += 1;
      return { outcome: "succeeded", receipt: { status: "published" } };
    },
  });
  const firstRepeat = await repeated.prepare(proposalInput(owner, "repeat-first", undefined, "repo-repeat"));
  await repeated.approve({ ownerUserId: owner, proposalId: firstRepeat.proposal.id, idempotencyKey: "repeat-first-key", requestId: "repeat-first-request" });
  const secondRepeat = await repeated.prepare(proposalInput(owner, "repeat-second", undefined, "repo-repeat"));
  await repeated.approve({ ownerUserId: owner, proposalId: secondRepeat.proposal.id, idempotencyKey: "repeat-second-key", requestId: "repeat-second-request" });
  assert.equal(repeatedDispatches, 2, "one stable connection can publish sequential proposals");

  const staleBinding = new ProposalLifecycleService({
    encryptionKey: key,
    verifyBinding: async () => { throw new McpProposalError("PROPOSAL_REVOKED", "Repository configuration changed", 409); },
    dispatch: async () => { throw new Error("invalidated proposal must not dispatch"); },
  });
  const stale = await staleBinding.prepare(proposalInput(owner, "stale-binding"));
  await assert.rejects(
    () => staleBinding.approve({ ownerUserId: owner, proposalId: stale.proposal.id, idempotencyKey: "stale-binding-key", requestId: "stale-binding-request" }),
    (error: unknown) => error instanceof McpProposalError && error.code === "PROPOSAL_REVOKED",
  );
  assert.equal((await staleBinding.get(owner, stale.proposal.id)).status, "invalidated", "binding changes make the active proposal terminal");

  // Expiry is enforced by the read path even before the maintenance loop runs.
  const expiring = await successful.prepare(proposalInput(owner, "target-expiring", new Date(Date.now() + 20)));
  await sleep(50);
  await assert.rejects(() => successful.get(owner, expiring.proposal.id), (error: unknown) => error instanceof McpProposalError && error.code === "PROPOSAL_EXPIRED");

  await closePool();
  console.log("[mcp-proposal-lifecycle] PostgreSQL integration checks passed.");
} finally {
  await closeDatabasePool?.().catch(() => undefined);
  await testPool?.end().catch(() => undefined);
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
  } finally {
    await admin.end();
  }
}

function proposalInput(ownerUserId: string, suffix: string, expiresAt?: Date, repositoryId = `repo-${suffix}`) {
  return {
    ownerUserId,
    connectionId: `connection-${ownerUserId}`,
    workspaceId: "workspace-test",
    repositoryId,
    branch: "main",
    configRevision: "config-v1",
    baseHeadSha: "base-sha",
    actionType: "create_transaction",
    schemaVersion: "ledger.v1",
    canonicalAction: { operation: "create_transaction", nonce: suffix, postings: [{ account: "Expenses:Food", amount: "10.00" }] },
    exactReview: { title: "Lunch", exact_lines: ["2026-09-13 * Lunch"] },
    expiresAt,
  };
}

async function installSchema(pool: pg.Pool): Promise<void> {
  await pool.query(`CREATE TABLE "user" (id text PRIMARY KEY); INSERT INTO "user" (id) VALUES ('user-owner'), ('user-other');`);
  await pool.query("CREATE TABLE ledger_guide_consents (workspace_id text, user_id text)");
  await pool.query(`CREATE TABLE workspace_activity (
    id UUID PRIMARY KEY, event_key TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
    actor_id TEXT NOT NULL, event_type TEXT NOT NULL, outcome TEXT NOT NULL, request_id TEXT,
    reference_id TEXT, revision TEXT, occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  for (const name of ["0012_mcp_proposal_lifecycle", "0021_standalone_proposal_retention"]) {
    const migration = await readFile(new URL(`../drizzle/${name}.sql`, import.meta.url), "utf8");
    await pool.query(migration.replaceAll("--> statement-breakpoint", ""));
  }
}

function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
