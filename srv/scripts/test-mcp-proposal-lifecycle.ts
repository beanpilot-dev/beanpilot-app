/**
 * PostgreSQL lifecycle integration test.
 *
 * The test intentionally refuses DATABASE_URL and requires a separately
 * supplied admin URL. It creates a throw-away database, applies the
 * full migration chain, and drops that database in finally.
 *
 * Run with:
 *   MCP_PROPOSAL_TEST_ADMIN_URL=postgresql://... npm exec tsx scripts/test-mcp-proposal-lifecycle.ts
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import pg from "pg";

const adminUrl = process.env.MCP_PROPOSAL_TEST_ADMIN_URL;
if (!adminUrl) throw new Error("MCP_PROPOSAL_TEST_ADMIN_URL is required; refusing to use the application database");

const admin = new pg.Pool({ connectionString: adminUrl });
const databaseName = `mcp_lifecycle_${process.pid}_${Date.now()}_${randomBytes(3).toString("hex")}`;
let issuerId: string;
let testPool: pg.Pool | null = null;
let closeDatabasePool: (() => Promise<void>) | null = null;

try {
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  const target = new URL(adminUrl);
  target.pathname = `/${databaseName}`;
  process.env.DATABASE_URL = target.toString();
  process.env.BETTER_AUTH_URL = process.env.FRONTEND_URL = "http://localhost:3000";
  process.env.MCP_PUBLIC_BASE_URL = "http://localhost:3000/api/mcp";
  process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("base64url");
  process.env.MCP_PROPOSAL_ENCRYPTION_KEY = randomBytes(32).toString("base64url");
  process.env.MCP_PROPOSAL_SHARED_SECRET = randomBytes(32).toString("base64url");
  testPool = new pg.Pool({ connectionString: target.toString() });
  const { closePool } = await import("../src/db/pool.js");
  closeDatabasePool = closePool;
  await (await import("../src/db/migrate.js")).migrateDatabase();
  await testPool.query(`
    INSERT INTO "user" (id,name,email) VALUES ('user-owner','Owner','owner@example.test'), ('user-other','Other','other@example.test');
    INSERT INTO workspaces (id,name,integration_status) VALUES ('workspace-test','Fixture','ready');
    INSERT INTO workspace_members (id,workspace_id,user_id,role) VALUES ('member','workspace-test','user-owner','owner');
    INSERT INTO github_installations (id,workspace_id,installation_id,status) VALUES ('installation','workspace-test',41,'active');
    INSERT INTO github_repositories (id,installation_id,workspace_id,repo_id,full_name,owner,enabled_status,default_branch)
      VALUES ('repo-test','installation','workspace-test',42,'fixture/ledger','fixture','enabled','main')`);
  const { createMcpConnection, issueMcpDeveloperToken, revokeMcpDeveloperToken } = await import("../src/db/mcp-connections.js");
  await createMcpConnection({ id: "connection-user-owner", userId: "user-owner", workspaceId: "workspace-test", repositoryId: "repo-test",
    branch: "main", configRevision: "config-v1", resource: "https://fixture.example.test/c/fixture", label: "Fixture" });
  const issue = () => issueMcpDeveloperToken("connection-user-owner", ["ledger:read", "ledger:propose"], new Date(Date.now() + 3600000));
  issuerId = (await issue()).id;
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
  assert.ok(await markDispatchStarted(claimed.id, claimed.leaseId, issuerId));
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
  const firstRepeat = await repeated.prepare(proposalInput(owner, "repeat-first"));
  await repeated.approve({ ownerUserId: owner, proposalId: firstRepeat.proposal.id, idempotencyKey: "repeat-first-key", requestId: "repeat-first-request" });
  const secondRepeat = await repeated.prepare(proposalInput(owner, "repeat-second"));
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

  // Revoking only the originating client after approval must stop queued recovery.
  const second = await issue();
  const stopped = await successful.prepare({ ...proposalInput(owner, "queued-revocation"), issuerId: second.id });
  const queuedRevocation = await approveProposal({ proposalId: stopped.proposal.id, ownerUserId: owner,
    idempotencyKey: "revoked-key", requestId: "revoked-request" });
  assert.ok(queuedRevocation?.operation);
  const calls = dispatchCount;
  assert.ok(await revokeMcpDeveloperToken(second.id, "connection-user-owner"));
  await successful.recoverQueued();
  assert.equal(dispatchCount, calls);
  assert.equal((await getOperationForOwner(queuedRevocation.operation.id, owner))?.failureCode, "PROPOSAL_REVOKED");

  // Expiry is enforced by the read path even before the maintenance loop runs.
  const expiring = await successful.prepare(proposalInput(owner, "target-expiring", new Date(Date.now() + 200)));
  await sleep(250);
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

function proposalInput(ownerUserId: string, suffix: string, expiresAt?: Date) {
  return {
    ownerUserId,
    connectionId: `connection-${ownerUserId}`,
    workspaceId: "workspace-test",
    issuerId,
    repositoryId: "repo-test",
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

function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
