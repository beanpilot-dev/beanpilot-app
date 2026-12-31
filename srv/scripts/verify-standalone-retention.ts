/** Isolated PostgreSQL, no hosted credentials or ledger files. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import pg from "pg";

const url = process.env.STANDALONE_TEST_ADMIN_URL;
if (!url) throw new Error("STANDALONE_TEST_ADMIN_URL required");
const admin = new pg.Pool({ connectionString: url });
const dbName = "standalone_retention_" + randomBytes(8).toString("hex");
const canary = "PRIVATE_BODY_" + randomBytes(12).toString("hex");
const originalFetch = globalThis.fetch;
const originalOut = process.stdout.write;
const originalErr = process.stderr.write;
let leaked = false;
let step = "fixture";
let created = false;
let closePool: (() => Promise<void>) | undefined;
try {
  await admin.query(`CREATE DATABASE "${dbName}"`);
  created = true;
  const target = new URL(url);
  target.pathname = "/" + dbName;
  Object.assign(process.env, {
    NODE_ENV: "test", BEANPILOT_STANDALONE: "1", BEANPILOT_DEMO: "0", DATABASE_URL: target.href,
    FRONTEND_URL: "https://owner.example.test", AGENT_CORE_URL: "http://runtime.invalid",
    LEDGER_RUNTIME_SECRET: randomBytes(32).toString("hex"), BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  });
  delete process.env.MCP_PROPOSAL_KEY;
  delete process.env.MCP_PROPOSAL_ENCRYPTION_KEY;
  const { migrateDatabase } = await import("../src/db/migrate.js");
  const pool = await import("../src/db/pool.js");
  closePool = pool.closePool;
  await migrateDatabase();
  await pool.verifyDatabaseSchema();
  const db = pool.getPool();
  const { configureStandaloneOwner, getStandaloneOwner } = await import("../src/db/standalone.js");
  const { pendingBodies, ProposalMemory } = await import("../src/lib/standalone-proposal-memory.js");
  const { ProposalLifecycleService, McpProposalError, canonicalJson } = await import("../src/services/mcp-proposals.js");
  // Match ledger.v1 sort_keys=True even on hosts with a different locale.
  assert.equal(canonicalJson({ a: [{ z: 1, Z: 2 }], "记": 3, Z: 4 }, true), '{"Z":4,"a":[{"Z":2,"z":1}],"记":3}');
  const { revokeMcpConnection, issueMcpDeveloperToken } = await import("../src/db/mcp-connections.js");
  const { approveProposal, claimQueuedOperation, markDispatchStarted } = await import("../src/db/mcp-proposals.js");
  const { sweepStandaloneProposals } = await import("../src/db/standalone-proposals.js");
  const binding = { source_id: "sha256:" + "a".repeat(64), branch: "main", config_version: "sha256:" + "b".repeat(64) };
  let outbound = 0;
  globalThis.fetch = async () => {
    outbound++;
    return Response.json({ status: "ok", binding, preflight: { status: "CLEAN" }, capabilities: ["preflight", "ledger_status"] });
  };
  const credentials = { email: "owner@example.test", password: randomBytes(24).toString("hex") };
  assert((await configureStandaloneOwner("init", credentials)).ok);
  const owner = await getStandaloneOwner();
  assert(owner);
  const ownerUserId = owner.userId;
  const workspaceId = owner.workspace.id;
  const sessionId = "fixture_session";
  await db.query(`INSERT INTO "session" (id,"userId","expiresAt",token)
    VALUES ($1,$2,NOW() + INTERVAL '1 hour',$3)`, [sessionId, ownerUserId, randomBytes(32).toString("hex")]);
  const issuers = new Map<string, string>();
  const seedConnection = async (id: string) => {
    await db.query(`INSERT INTO mcp_connections
      (id,user_id,workspace_id,standalone_source_id,branch,config_revision,resource)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id, ownerUserId, workspaceId, binding.source_id,
      binding.branch, binding.config_version, "https://owner.example.test/api/mcp/c/" + id]);
    const token = await issueMcpDeveloperToken(id, ["ledger:read", "ledger:propose"],
      new Date(Date.now() + 3_600_000), { id: sessionId, userId: ownerUserId });
    issuers.set(id, token.id);
  };
  await seedConnection("first");
  await seedConnection("second");
  // Use real owner and token grants with synthetic sealed bodies.
  const prepare = (connectionId = "first") => ({
    issuerId: issuers.get(connectionId)!,
    ownerUserId, workspaceId, connectionId, repositoryId: binding.source_id, branch: binding.branch,
    configRevision: binding.config_version, baseHeadSha: "0".repeat(40), actionType: "change_set",
    schemaVersion: "ledger.v1", canonicalAction: { action: canary }, exactReview: { changes: [canary] },
  });
  const approval = (proposalId: string) => ({
    proposalId, ownerUserId, sessionId, requestId: canary, idempotencyKey: canary + proposalId,
  });
  const noLeak = (error: unknown) => error instanceof McpProposalError && !JSON.stringify(error).includes(canary)
    && !error.message.includes(canary);
  const expected = (code: string) => (error: unknown) => noLeak(error) && (error as Error & {code: string}).code === code;
  const checkStorage = async () => {
    const rows = await db.query(`SELECT to_jsonb(p) AS metadata FROM mcp_proposals p
      UNION ALL SELECT to_jsonb(o) FROM mcp_operations o`);
    assert(!JSON.stringify(rows.rows).includes(canary));
    assert.equal((await db.query("SELECT count(*)::int AS n FROM mcp_proposals WHERE encrypted_payload IS NOT NULL OR payload_storage <> 'memory'")).rows[0].n, 0);
    const container = process.env.STANDALONE_TEST_CONTAINER;
    if (container) {
      assert.match(container, /^beanpilot-mcp-schema-[0-9]+-[0-9]+$/);
      const backup = execFileSync("docker", ["exec", container, "pg_dump", "-U", "postgres", "-Fp", dbName],
        { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 8 * 1024 * 1024 });
      assert(backup.includes("mcp_proposals") && !backup.includes(canary));
    }
  };
  let dispatched = 0;
  const service = new ProposalLifecycleService({
    dispatch: async ({envelope}) => {
      dispatched++;
      if (envelope.canonical_action.action !== canary) throw new Error("wrong body");
      return { outcome: "succeeded", receipt: { status: "published", commit_sha: "f".repeat(40), branch: canary, repository: canary } };
    },
  });

  // Capture any diagnostics from the lifecycle, including unexpected errors.
  const monitor = ((chunk: unknown) => {
    leaked ||= String(chunk).includes(canary);
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = monitor;
  process.stderr.write = monitor;
  step = "ownership, binding, immutable review, backup";
  const input = prepare();
  const preparing = service.prepare(input);
  input.exactReview.changes[0] = "changed";
  const {proposal} = await preparing;
  assert.deepEqual(proposal.review, { changes: [canary] });
  assert.deepEqual((await service.get(ownerUserId, proposal.id, "first")).review, { changes: [canary] });
  await assert.rejects(service.get("someone-else", proposal.id), expected("PROPOSAL_NOT_FOUND"));
  await assert.rejects(service.get(ownerUserId, proposal.id, "second"), expected("PROPOSAL_NOT_FOUND"));
  await assert.rejects(service.approve({ ...approval(proposal.id), ownerUserId: "other" }), expected("PROPOSAL_NOT_FOUND"));
  await assert.rejects(service.approve({ ...approval(proposal.id), sessionId: undefined }), expected("PROPOSAL_REVOKED"));
  await assert.rejects(service.prepare({ ...prepare(), issuerId: undefined }), expected("PROPOSAL_REVOKED"));
  await assert.rejects(service.prepare({ ...prepare(), issuerId: issuers.get("second") }), expected("PROPOSAL_REVOKED"));
  await assert.rejects(service.prepare({ ...prepare(), branch: "other" }), expected("PROPOSAL_REVOKED"));
  await assert.rejects(service.prepare({ ...prepare(), configRevision: binding.source_id }), expected("PROPOSAL_REVOKED"));
  await assert.rejects(service.prepare({ ...prepare(), schemaVersion: canary }), expected("INVALID_PROPOSAL"));
  await assert.rejects(service.prepare({ ...prepare(), expiresAt: new Date(Date.now() + 3_600_000) }), expected("INVALID_PROPOSAL"));
  await assert.rejects(db.query("UPDATE mcp_proposals SET encrypted_payload='forbidden' WHERE id=$1", [proposal.id]), { code: "23514" });
  await checkStorage();

  step = "concurrent claim, replay, minimal receipt";
  const results = await Promise.all([service.approve(approval(proposal.id)), service.approve(approval(proposal.id))]);
  const completed = await service.approve(approval(proposal.id));
  assert(results.every(r => r.operation.id === completed.operation.id));
  assert.equal(dispatched, 1);
  assert(!pendingBodies.read(proposal.id) && !completed.proposal.review);
  assert.deepEqual(completed.operation.receipt, { status: "published", commit_sha: "f".repeat(40) });
  const snapshot = await service.get(ownerUserId, proposal.id, "first");
  assert.equal(snapshot.status, "succeeded");
  assert.deepEqual(snapshot.operation, completed.operation);
  assert.equal(snapshot.review, null);

  step = "rejection, expiry, capacity, tampering";
  const reject = (await service.prepare(prepare())).proposal.id;
  await service.reject(ownerUserId, reject);
  assert(!pendingBodies.read(reject));
  const short = (await service.prepare({ ...prepare(), expiresAt: new Date(Date.now() + 240) })).proposal.id;
  await new Promise(resolve => setTimeout(resolve, 280));
  assert(!pendingBodies.read(short));
  await sweepStandaloneProposals();
  assert.equal((await service.get(ownerUserId, short)).status, "expired");
  const locker = await db.connect();
  async function waitPastExpiry() {
    // Wait for a real lock wait in PostgreSQL, not a guessed event order.
    let waitingOnLock = false;
    for (let retry = 0; retry < 80; retry++) {
      const locks = await locker.query(`SELECT 1 FROM pg_stat_activity WHERE
        pg_backend_pid()=ANY(pg_blocking_pids(pid)) AND datname=current_database()`);
      if (locks.rowCount) { waitingOnLock = true; break; }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert(waitingOnLock);
    await new Promise(resolve => setTimeout(resolve, 1250));
  }
  step = "expiry while reading a receipt";
  const delayed = (await service.prepare({ ...prepare(), expiresAt: new Date(Date.now() + 1200) })).proposal.id;
  try {
    await locker.query("BEGIN");
    await locker.query("LOCK TABLE mcp_operations IN ACCESS EXCLUSIVE MODE");
    const reading = service.get(ownerUserId, delayed);
    await waitPastExpiry();
    await locker.query("COMMIT");
    await assert.rejects(reading, expected("PROPOSAL_EXPIRED"));
    assert(!pendingBodies.read(delayed));
    step = "expiry while blocked at dispatch";
    const blocked = (await service.prepare({ ...prepare(), expiresAt: new Date(Date.now() + 1200) })).proposal.id;
    await locker.query("BEGIN");
    await locker.query("SELECT 1 FROM mcp_connections WHERE id='first' FOR UPDATE");
    const waiting = service.approve(approval(blocked));
    await waitPastExpiry();
    assert(!pendingBodies.read(blocked));
    await locker.query("COMMIT");
    const result = await waiting;
    assert(["cancelled", "reconciliation_required"].includes(result.operation.status));
    assert.equal(dispatched, 1);
  } finally {
    await locker.query("ROLLBACK");
    locker.release();
  }
  step = "capacity, tampering";
  const altered = (await service.prepare(prepare())).proposal.id;
  await db.query("UPDATE mcp_proposals SET integrity_digest='invalid' WHERE id=$1", [altered]);
  await assert.rejects(service.approve(approval(altered)), expected("PROPOSAL_INTEGRITY_FAILED"));
  await service.reject(ownerUserId, altered);
  const bytes = new ProposalMemory();
  assert(!bytes.reserve("too-big", "x".repeat(8 * 1024 * 1024 + 1), Date.now() + 1000, issuers.get("first")!));
  const ids: string[] = [];
  for (let n = 0; n < 32; n++) ids.push((await service.prepare(prepare())).proposal.id);
  await assert.rejects(service.prepare(prepare()), expected("PROPOSAL_CAPACITY"));
  assert(pendingBodies.read(ids[0]));
  await Promise.all(ids.map(id => service.reject(ownerUserId, id)));

  step = "disconnect, unknown outcome, failure redaction";
  const unknown = new ProposalLifecycleService({dispatch: async () => { throw new Error(canary); }});
  const lost = (await unknown.prepare(prepare())).proposal.id;
  const quarantined = await unknown.approve(approval(lost));
  assert.equal(quarantined.operation.status, "reconciliation_required");
  assert(!pendingBodies.read(lost));
  const failure = new ProposalLifecycleService({dispatch: async () => ({outcome:"failed", code: canary})});
  const failed = (await failure.prepare(prepare())).proposal.id;
  assert.equal((await failure.approve(approval(failed))).operation.failure_code, "RUNTIME_FAILED");
  assert(!pendingBodies.read(failed));

  step = "unmarked and marked operations after restart";
  async function queue(claim: boolean, mark: boolean) {
    const id = (await service.prepare(prepare())).proposal.id;
    const approved = await approveProposal({ ownerUserId, proposalId: id, requestId: "req-" + id, idempotencyKey: id });
    assert(approved?.operation);
    if (claim) {
      const op = await claimQueuedOperation({ operationId: approved.operation.id, leaseSeconds: 120 });
      assert(op?.leaseId);
      if (mark) assert(await markDispatchStarted(op.id, op.leaseId, issuers.get("first"), sessionId));
    }
    return id;
  }
  const active = (await service.prepare(prepare())).proposal.id;
  const queued = await queue(false,false);
  const unmarked = await queue(true,false);
  const marked = await queue(true,true);
  pendingBodies.clear();
  await sweepStandaloneProposals(true);
  assert.equal((await service.recoverQueued()).attempted, 0);
  for (const id of [active, queued, unmarked, marked]) {
    const current = await service.get(ownerUserId, id);
    assert.equal(current.review, null);
    assert.equal(current.status, id === marked ? "reconciliation_required" : "invalidated");
    if (id !== active) assert.equal(current.operation?.status, id === marked ? "reconciliation_required" : "cancelled");
  }
  assert.equal((await service.approve(approval(marked))).operation.status, "reconciliation_required");
  assert.equal(dispatched, 1);

  step = "revocation during approval, rebind and backup";
  const cancelled = await queue(true,false);
  const revoked = (await service.prepare(prepare())).proposal.id;
  const survivor = (await service.prepare(prepare("second"))).proposal.id;
  await assert.rejects(service.approve({ ...approval(revoked), verifyBinding: async () => {
    assert(await revokeMcpConnection("first", ownerUserId, true));
  }}), expected("PROPOSAL_ALREADY_RESOLVED"));
  assert(!pendingBodies.read(revoked) && !pendingBodies.read(cancelled) && pendingBodies.read(survivor));
  assert.equal((await service.get(ownerUserId, cancelled)).operation?.status, "cancelled");
  assert.equal(outbound, 1);
  binding.source_id = "sha256:" + "c".repeat(64);
  assert((await configureStandaloneOwner("rebind", credentials)).ok);
  assert(!pendingBodies.read(survivor));
  assert.equal((await service.get(ownerUserId, survivor)).status, "invalidated");
  assert.equal(dispatched, 1);
  assert.equal(outbound, 2);
  await checkStorage();
  assert(!leaked);
} catch (error) {
  originalErr.call(process.stderr, "Standalone retention failed during " + step + " (" +
    (error instanceof Error ? error.name : "unknown") + ")\n");
  process.exitCode = 1;
} finally {
  process.stdout.write = originalOut;
  process.stderr.write = originalErr;
  globalThis.fetch = originalFetch;
  await closePool?.();
  try {
    if (created) await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
  } finally {
    await admin.end();
  }
}
if (!process.exitCode) console.log("Standalone approval lifecycle, isolation and restart checks passed");
