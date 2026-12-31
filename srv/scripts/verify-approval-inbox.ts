/** Owner-only browser discovery. Run twice against disposable Postgres, no Core/LLM credentials. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import Fastify from "fastify";
import pg from "pg";
import type { ChatReviewTarget } from "../src/services/approval-preview.js";
import { approvalInput, seedApprovalOwner } from "./approval-fixture.js";

const url = process.env.STANDALONE_TEST_ADMIN_URL;
if (!url) throw new Error("STANDALONE_TEST_ADMIN_URL required. Refusing the application database.");
const admin = new pg.Pool({ connectionString: url });
const name = "approval_inbox_" + randomBytes(10).toString("hex");
const standalone = process.argv.includes("--standalone");
const mode = standalone ? "standalone" : "hosted";
const app = Fastify({ logger: false, disableRequestLogging: true });
const network = globalThis.fetch;
let outbound = 0;
let created = false;
let close: (() => Promise<void>) | undefined;
let step = "bootstrap";
try {
  await admin.query(`CREATE DATABASE "${name}"`);
  created = true;
  const targetUrl = new URL(url);
  targetUrl.pathname = "/" + name;
  const origin = "https://app.example.test";
  Object.assign(process.env, {
    NODE_ENV: "test", BEANPILOT_DEMO: "0", BEANPILOT_STANDALONE: standalone ? "1" : "0",
    BEANPILOT_PERSONAL_MODELS: "0", DATABASE_URL: targetUrl.href, OPENAI_API_KEY: "",
    FRONTEND_URL: origin, BETTER_AUTH_URL: origin, BETTER_AUTH_TRUSTED_ORIGINS: origin, SITE_URL: origin,
    MCP_ENABLED: "true", MCP_PUBLIC_BASE_URL: origin + "/api/mcp", BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    MCP_PROPOSAL_ENCRYPTION_KEY: standalone ? "" : randomBytes(32).toString("hex"),
    LEDGER_RUNTIME_SECRET: randomBytes(32).toString("hex"),
  });
  const pool = await import("../src/db/pool.js");
  close = pool.closePool;
  await (await import("../src/db/migrate.js")).migrateDatabase();
  const db = pool.getPool();
  const { config } = await import("../src/config.js");
  const { auth } = await import("../src/lib/auth.js");
  const { createConversation } = await import("../src/db/conversations.js");
  const {
    claimPendingAction, createPendingAction, createWorkflow, expirePendingActions, markHostedDispatch,
    matchesReviewedMembers, releaseClaimBeforePublish, summarizePendingAction,
  } = await import("../src/db/workflows.js");
  const { chatDecisionAccess } = await import("../src/services/approval-inbox.js");
  const { createMcpConnection, createStandaloneMcpConnection, issueMcpDeveloperToken } = await import("../src/db/mcp-connections.js");
  const { ProposalMemory, pendingBodies } = await import("../src/lib/standalone-proposal-memory.js");
  const { ProposalLifecycleService } = await import("../src/services/mcp-proposals.js");
  let dispatches = 0;
  const lifecycle = new ProposalLifecycleService({
    encryptionKey: randomBytes(32),
    dispatch: async ({ operationId }) => {
      dispatches++;
      return { outcome: "succeeded", receipt: {
        status: "published", operation_id: operationId, commit_sha: "8".repeat(40),
      } };
    },
  });
  const session = { id: "session", userId: "owner-1" };
  let target: ChatReviewTarget;
  let workspaceId: string;
  let repositoryId: string;
  let revision: string;
  step = "seed owner";
  if (standalone) {
    await db.query(`INSERT INTO "user" (id,name,email) VALUES ('owner-1','owner','fixture@example.test');
      INSERT INTO workspaces(id,name,storage_kind,management_enabled) VALUES ('workspace-1','Fixture','standalone',true);
      INSERT INTO workspace_members(id,user_id,workspace_id,role) VALUES ('member','owner-1','workspace-1','owner');
      INSERT INTO standalone_bindings(workspace_id,owner_user_id,source_id,branch,config_version)
        VALUES ('workspace-1','owner-1','sha256:'||repeat('c',64),'main','sha256:'||repeat('e',64))`);
    const owner = await (await import("../src/db/standalone.js")).getStandaloneOwner();
    assert(owner);
    workspaceId = owner.workspace.id;
    repositoryId = owner.binding.source_id;
    revision = owner.binding.config_version;
    target = { owner: owner.userId, branch: owner.binding.branch, managementId: owner.workspace.managementVersion, deployment: owner.binding };
  } else {
    const owner = await seedApprovalOwner(db);
    await seedApprovalOwner(db, 2);
    ({ workspaceId, repositoryId, target } = owner);
    revision = owner.current.readRevision;
  }
  const userId = session.userId;
  await db.query(`INSERT INTO "session" (id,"userId","expiresAt",token)
    VALUES ($1,$2,NOW() + INTERVAL '1 hour',$3)`, [session.id, userId, randomBytes(32).toString("hex")]);
  let browserUser: string | null = userId;
  Object.assign(auth.api, { getSession: async () => browserUser &&
    ({ user: { id: browserUser }, session: { ...session, userId: browserUser } }) });
  await app.register((await import("../src/routes/approvals.js")).default);
  await app.register((await import("../src/routes/conversations.js")).default);
  await app.register((await import("../src/routes/mcp-proposals.js")).default, { lifecycle });
  await app.ready();
  globalThis.fetch = async () => { outbound++; throw new Error("Unexpected network access"); };
  const get = (url: string) => app.inject({ method: "GET", url });
  const read = async (url: string) => {
    const response = await get(url);
    assert.equal(response.statusCode, 200);
    if (url.startsWith("/approvals")) {
      assert.equal(response.headers["cache-control"], "no-store");
      assert(response.headers["set-cookie"]);
    }
    return response.json();
  };
  const summary = () => read("/approvals/summary");
  const list = (query = "") => read("/approvals?" + query);
  step = "browser-only owner scope";
  browserUser = null;
  assert.equal((await get("/approvals/summary")).statusCode, 401);
  browserUser = userId;
  assert.equal((await app.inject({ method: "GET", url: "/approvals", headers: { authorization: "Bearer fixture" } })).statusCode, 401);
  assert.equal((await get("/approvals?limit=1000")).statusCode, 400);
  assert.equal((await get("/approvals?workspace_id=other")).statusCode, 400);
  assert.equal((await get("/approvals?cursor=unexpected")).statusCode, 400);
  assert.deepEqual((await summary()).sources, ["mcp"]);
  assert.equal((await summary()).chat_revision, null);
  if (standalone) {
    assert.equal((await get("/approvals?source=chat")).statusCode, 404);
    config.modelHistory.present = true;
  }
  assert.equal((await summary()).pending_count, 0);
  assert.equal((await list()).total, 0);

  step = "chat single and old group";
  const conversation = await createConversation(userId, "Chat label");
  assert(conversation);
  const scope = { workspaceId, conversationId: conversation.id };
  const workflow = () => createWorkflow({ ...scope, protocolMode: "pending_action" });
  const expires = new Date(Date.now() + 1_000_000);
  async function add(workflowId: string, base = "a".repeat(40)) {
    const input = await approvalInput(target, { base, expires });
    return (await createPendingAction({ ...scope, workflowId, ...input })).action;
  }
  const first = await add((await workflow()).id);
  const group = await workflow();
  const actions = [await add(group.id), await add(group.id)];
  const members = actions.map(({ id, payload_digest }) => ({ id, payload_digest }));
  assert(matchesReviewedMembers(actions, [...members].reverse()));
  assert(!matchesReviewedMembers(actions, [members[1], members[1]]));
  assert(!matchesReviewedMembers(actions, members.slice(0, 1)));
  assert(!matchesReviewedMembers(actions, [members[0], { ...members[1], payload_digest: "stale" }]));
  assert.equal(await chatDecisionAccess(userId, workspaceId, group.id, actions), "review");
  assert.equal(await chatDecisionAccess(userId, workspaceId, group.id, [actions[0]]), null);
  const detail = (workflowId: string) => read("/approvals/chat/" + workflowId);
  const firstDetail = await detail(first.workflow_id);
  const originalScope = firstDetail.scope;
  assert.equal(originalScope.repository_id, repositoryId);
  assert.equal(originalScope.branch, target.branch);
  assert.match(originalScope.revision, /^[a-f0-9]{64}$/);
  assert.deepEqual((await summary()).scope, originalScope);
  assert.deepEqual((await list()).scope, originalScope);
  assert.equal(firstDetail.item.state, "active");
  assert.equal(firstDetail.actions[0].id, first.id);
  assert.equal(firstDetail.actions[0].display_summary.review.operations[0].diff, "private directive");
  assert(firstDetail.csrf_token);
  assert(!/private commit|mutation_plan|execution_spec|runtime_seal|opaque_payload/.test(JSON.stringify(firstDetail)));
  const groupDetail = await detail(group.id);
  assert.equal(groupDetail.actions.length, 2);
  assert.equal(groupDetail.item.counts.insert, 2);
  assert.equal((await summary()).pending_count, 2);
  const activeBadges = (await summary()).chat_revision;
  assert.match(activeBadges, /^2:[a-f0-9]{1,16}$/);
  assert.equal((await read("/conversations"))[0].pending_action_count, 2);
  browserUser = "owner-2";
  assert.equal((await get("/approvals/chat/" + group.id)).statusCode, standalone ? 403 : 404);
  if (!standalone) {
    assert.equal((await summary()).pending_count, 0);
    assert.notEqual((await summary()).scope.revision, originalScope.revision);
  }
  browserUser = userId;

  step = "prepare MCP";
  const connectionId = "fixture";
  const resource = origin + "/api/mcp/c/" + connectionId;
  const connection = { id: connectionId, resource, label: "Connection label", workspaceId };
  if (target.deployment) await createStandaloneMcpConnection({ ...connection, session, binding: target.deployment });
  else await createMcpConnection({ ...connection, userId, repositoryId, branch: target.branch, configRevision: revision });
  const token = await issueMcpDeveloperToken(connectionId, ["ledger:read", "ledger:propose"],
    new Date(Date.now() + 3_600_000), session);
  async function prepare(issuerId = token.id, actionType = "change_set", base = "a".repeat(40)) {
    const action = await approvalInput(target, { base, expires });
    const result = await lifecycle.prepare({
      ownerUserId: userId, connectionId, workspaceId, repositoryId, branch: target.branch, configRevision: revision,
      issuerId, actionType, schemaVersion: "ledger.v1", expiresAt: expires, baseHeadSha: base,
      canonicalAction: action.opaquePayload,
      exactReview: { operations: [{ type: "replace", kind: "price" }], diff: "private MCP" },
    });
    return result.proposal.id;
  }
  const proposal = await prepare();
  const guide = await prepare(token.id, "guide_change");
  assert.equal((await summary()).pending_count, 4);
  assert.equal((await summary()).chat_revision, activeBadges, "MCP changes do not reload the conversation list");
  assert.equal((await list("source=mcp")).total, 2);
  assert.equal((await list("source=chat")).total, 2);
  assert.equal((await list("source=mcp")).items.find((x: any) => x.id === proposal).kind, "price");
  assert.equal((await list()).items.find((x: any) => x.id === guide).kind, "guide_change");
  const pages = [];
  let cursor: string | null = null;
  do {
    const page = await list("limit=1" + (cursor ? "&cursor=" + cursor : ""));
    assert.equal(page.total, 4);
    assert.equal(page.items.length, 1);
    assert(!/private|review_issuer|payload_digest|config_revision|mutation_plan|opaque_payload/.test(JSON.stringify(page)));
    pages.push(page.items[0].id);
    cursor = page.next_cursor;
    if (cursor) assert.equal((await get("/approvals?section=recent&cursor=" + cursor)).statusCode, 400);
  } while (cursor && pages.length <= 4);
  assert.deepEqual(pages, [...[first.workflow_id, group.id].sort(), ...[proposal, guide].sort()]);

  step = "constant-cost discovery";
  const query = db.query.bind(db);
  const memoryRead = ProposalMemory.prototype.read;
  const reads: { sql: string; rows: number }[] = [];
  let rejectMcp = false;
  let decrypted = 0;
  Object.assign(db, { query: async (...args: [string, unknown[]]) => {
    const sql = typeof args[0] === "string" ? args[0] : (args[0] as { text: string }).text;
    if (rejectMcp && sql.includes("proposals AS (")) throw new Error("private fixture failure");
    const result = await query(...args);
    reads.push({ sql, rows: result.rowCount ?? 0 });
    return result;
  } });
  ProposalMemory.prototype.read = function(id) { decrypted++; return memoryRead.call(this, id); };
  const measurements: number[][] = [];
  async function measure(path: string, count: number) {
    reads.length = 0;
    const data = await read(path);
    if (path === "/conversations") {
      assert.equal(data.length, count);
      assert.equal(data.find((row: any) => row.id === conversation!.id).pending_action_count, 2);
    } else if (path === "/approvals/summary") assert.equal(data.pending_count, 4);
    else assert.equal(data.items.length, 2);
    for (const { sql } of reads) {
      const projection = sql.replaceAll("p.encrypted_payload IS NULL", "");
      assert(!/opaque_payload|display_summary|encrypted_payload|result_receipt|conversation_messages|FOR (?:UPDATE|SHARE)/i.test(projection));
      assert(!/^\s*(INSERT|UPDATE|DELETE)/i.test(sql));
    }
    return [reads.length, reads.reduce((n, r) => n + r.rows, 0)];
  }
  try {
    let previous = 1;
    for (const size of [1, 100, 1_000]) {
      if (size > previous) await db.query(`INSERT INTO conversations (id,user_id,workspace_id,name,hosted_binding_id,standalone_binding_id)
        SELECT 'extra-'||n,c.user_id,c.workspace_id,'Extra',c.hosted_binding_id,c.standalone_binding_id
        FROM conversations c, generate_series($2::int,$3::int) n WHERE c.id=$1`, [conversation.id, previous + 1, size]);
      previous = size;
      const counts = [...await measure("/conversations", size),
        ...await measure("/approvals/summary", size), ...await measure("/approvals?limit=2", size)];
      measurements.push(counts);
      assert.equal(counts[0], measurements[0][0]);
      assert.equal(counts[1] - size, measurements[0][1] - 1);
      assert.deepEqual(counts.slice(2), measurements[0].slice(2));
    }
    assert.equal(decrypted, 0);
    rejectMcp = true;
    const partial = await summary();
    assert.equal(partial.pending_count, null);
    assert.deepEqual(partial.unavailable_sources, ["mcp"]);
    assert.equal((await list()).total, null);
    assert.equal((await list("source=chat")).total, 2);
    const failure = await get("/approvals?source=mcp");
    assert.equal(failure.statusCode, 503);
    assert(!failure.body.includes("private fixture failure"));
  } finally {
    Object.assign(db, { query });
    ProposalMemory.prototype.read = memoryRead;
  }
  console.log(mode, "SQL calls/rows for conversations, summary, page at 1/100/1000 conversations", measurements);

  step = "owner identity and credential generations";
  if (!standalone) {
    await db.query(`INSERT INTO "oauthResource" (id,identifier,name,"allowedScopes")
      VALUES ('resource',$1,'Fixture','["ledger:read","ledger:propose"]')`, [resource]);
    await db.query(`INSERT INTO "oauthClient" (id,"clientId","userId","redirectUris",metadata)
      VALUES ('client','oauth',$1,'["https://fixture.example.test/callback"]','{"token_generation":"v1"}')`, [userId]);
    await db.query(`INSERT INTO "oauthClientResource" ("clientId","resourceId") VALUES ('oauth',$1)`, [resource]);
    const id = await prepare(JSON.stringify({ clientId: "oauth", generation: "v1", issuedAt: 1 }));
    assert.equal((await summary()).pending_count, 5);
    await db.query(`UPDATE "oauthClient" SET metadata='{"token_generation":"v2"}' WHERE id='client'`);
    assert.equal((await summary()).pending_count, 4);
    assert.equal((await list("section=recent")).items.find((x: any) => x.id === id).state, "invalidated");
    await db.query("UPDATE mcp_proposals SET review_issuer=NULL WHERE id=$1", [proposal]);
    assert.equal((await summary()).pending_count, 3);
    assert.equal((await list("section=recent")).items.find((x: any) => x.id === proposal).state, "unverified");
    assert((await read("/mcp/proposals/" + proposal)).proposal.review);
    await db.query("UPDATE mcp_proposals SET review_issuer=$2 WHERE id=$1", [proposal, token.id]);
  } else {
    assert.equal((await db.query(`SELECT 1 FROM pending_actions WHERE review_kind IS NOT NULL
      OR review_counts IS NOT NULL OR opaque_payload<>'{}'::jsonb OR display_summary<>'{}'::jsonb`)).rowCount, 0);
    assert.equal((await db.query(`SELECT 1 FROM mcp_proposals WHERE review_kind IS NOT NULL OR review_counts IS NOT NULL
      OR review_issuer IS NOT NULL OR encrypted_payload IS NOT NULL`)).rowCount, 0);
  }
  await db.query("UPDATE mcp_developer_tokens SET expires_at=now()-interval '1 second' WHERE id=$1", [token.id]);
  assert.equal((await summary()).pending_count, 2);
  await db.query("UPDATE mcp_developer_tokens SET expires_at=now()+interval '1 hour' WHERE id=$1", [token.id]);
  await db.query("UPDATE mcp_connections SET revoked_at=now(),status='revoked' WHERE id=$1", [connectionId]);
  assert.equal((await list("source=mcp")).total, 0);
  await db.query("UPDATE mcp_connections SET revoked_at=NULL,status='active' WHERE id=$1", [connectionId]);
  assert.equal((await summary()).pending_count, 4);

  step = "read-only timeline, in-flight creator and legacy metadata";
  const { appendConversationMessage, pendingActionSummaryBlock } = await import("../src/db/conversation-messages.js");
  const { buildRunEvents } = await import("../src/routes/chat-run.js");
  const { listRecentRuns } = await import("../src/db/agent-runs.js");
  await appendConversationMessage({ conversationId: conversation.id, role: "assistant", source: "agent",
    blocks: [pendingActionSummaryBlock(summarizePendingAction(first))], content: "Ordinary message" });
  const history = () => read("/conversations/" + conversation.id + "/history");
  assert.equal((await history()).pending_actions.length, 3);
  if (!standalone) {
    step = "a corrupted display disables the entire group on every delivery path";
    await db.query(`UPDATE pending_actions SET display_summary=display_summary ||
      '{"diff":"forged diff","untrusted":"forged display"}'::jsonb WHERE id=$1`, [actions[0].id]);
    const damaged = await history();
    assert.equal(damaged.pending_actions.length, 1, "no partial group in chat");
    assert.equal((await detail(group.id)).item.state, "invalidated");
    const { listPendingActionsForWorkflow } = await import("../src/db/workflows.js");
    const corrupted = await listPendingActionsForWorkflow({ workflowId: group.id, workspaceId });
    assert.equal(await chatDecisionAccess(userId, workspaceId, group.id, corrupted), "read");
    assert(!JSON.stringify(damaged).includes("forged"));
    await db.query("UPDATE pending_actions SET display_summary=opaque_payload->'display' WHERE id=$1", [actions[0].id]);
  }
  await db.query(`INSERT INTO agent_runs(id,conversation_id,workflow_id,status)
    VALUES ('creator',$1,$2,'running')`, [conversation.id, first.workflow_id]);
  await db.query("UPDATE pending_actions SET creating_run_id='creator' WHERE id=$1", [first.id]);
  assert.equal((await detail(first.workflow_id)).item.state, "preparing");
  assert.notEqual((await summary()).chat_revision, activeBadges);
  assert.equal(await chatDecisionAccess(userId, workspaceId, first.workflow_id, [first]), "read");
  assert.equal((await summary()).pending_count, 3);
  await db.query(`UPDATE agent_runs SET agent_version='srv-chat-dispatch',
    updated_at=now()-INTERVAL '10 minutes' WHERE id='creator'`);
  const { expireInterruptedChatRuns, getActiveRun } = await import("../src/db/agent-runs.js");
  await expireInterruptedChatRuns();
  assert.equal(await getActiveRun(conversation.id), null, "interrupted creator releases the original conversation");
  assert.equal((await detail(first.workflow_id)).item.state, "failed");
  assert.equal((await history()).pending_actions.length, 2, "an incomplete turn cannot authorize a preview");
  assert.equal((await summary()).pending_count, 3);
  await db.query("UPDATE agent_runs SET status='succeeded' WHERE id='creator'");
  await db.query("UPDATE pending_actions SET review_management_id=NULL WHERE id=$1", [first.id]);
  assert.equal((await list("section=recent")).items.find((x: any) => x.id === first.workflow_id).state, "unverified");
  assert.equal((await detail(first.workflow_id)).item.state, "active");
  await db.query("UPDATE pending_actions SET review_management_id=$2 WHERE id=$1", [first.id, target.managementId]);
  assert.equal((await summary()).chat_revision, activeBadges);
  assert.equal(await chatDecisionAccess(userId, workspaceId, first.workflow_id, [first]), "review");

  step = "queued, dispatching and uncertain after expiry";
  const { approveProposal } = await import("../src/db/mcp-proposals.js");
  const queued = await approveProposal({ ownerUserId: userId, proposalId: proposal, idempotencyKey: "test", requestId: "test" });
  assert(queued?.operation);
  assert.equal((await list("section=follow_up")).items[0].state, "queued");
  await db.query(`UPDATE mcp_operations SET state='dispatching',dispatch_started_at=now(),lease_expires_at=now()+interval '1 minute'
    WHERE proposal_id=$1`, [proposal]);
  assert.equal((await list("section=follow_up")).items[0].state, "publishing");
  await db.query("UPDATE mcp_operations SET lease_expires_at=now()-interval '1 minute' WHERE proposal_id=$1", [proposal]);
  for (const missing of [false, true]) {
    if (missing) await db.query("UPDATE mcp_operations SET lease_expires_at=NULL WHERE proposal_id=$1", [proposal]);
    const decision = await lifecycle.get(userId, proposal, undefined, { requestId: "test", sessionId: session.id });
    assert.equal(decision.status, "reconciliation_required");
    assert.equal(decision.operation?.status, "reconciliation_required");
    assert.equal(decision.review, null);
    assert.equal((await list("section=follow_up")).items[0].state, "reconciliation_required");
    assert.equal((await db.query("SELECT state FROM mcp_operations WHERE proposal_id=$1", [proposal])).rows[0].state,
      "dispatching", "reading the expired lease does not advance it");
  }
  await db.query("UPDATE mcp_proposals SET expires_at=now()-interval '1 minute' WHERE id=$1", [proposal]);
  const uncertain = await add((await workflow()).id, "d".repeat(40));
  if (standalone) {
    await db.query(`UPDATE pending_actions SET state='applying',reconciliation_required_at=now(),standalone_dispatched_at=now(),
      expires_at=now()-interval '1 second' WHERE id=$1`, [uncertain.id]);
  } else {
    step = "hosted one-shot dispatch and lost response across expiry";
    const claim = async () => {
      const { action, status } = await claimPendingAction({
        actionId: uncertain.id, workspaceId, userId, resolutionIdempotencyKey: "test",
      });
      assert.equal(status, "claimed");
      assert(action?.claim_id);
      return { actionId: uncertain.id, workspaceId, claimId: action.claim_id };
    };
    const released = await claim();
    assert(await releaseClaimBeforePublish({ ...released, reason: "before_dispatch" }));
    const active = await claim();
    assert(!await markHostedDispatch(released));
    await db.query("UPDATE workspaces SET management_enabled=false WHERE id=$1", [workspaceId]);
    assert(!await markHostedDispatch(active));
    await db.query("UPDATE workspaces SET management_enabled=true WHERE id=$1", [workspaceId]);
    await db.query("UPDATE pending_actions SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [uncertain.id]);
    assert(!await markHostedDispatch(active));
    const unsent = await detail(uncertain.workflow_id);
    assert.equal(unsent.item.state, "failed");
    assert.equal(unsent.actions[0].result_receipt.status, "not_published");
    assert.equal(unsent.actions[0].reconciliation_required, false);
    assert.equal((await summary()).reconciliation_count, 1);
    // Older releases did not record the handoff. A dead claim with no
    // protocol marker or lease must never look like an ongoing publish.
    await db.query("UPDATE pending_actions SET hosted_dispatch_state=NULL WHERE id=$1", [uncertain.id]);
    for (const state of ["claimed", "applying"]) {
      await db.query("UPDATE pending_actions SET state=$2 WHERE id=$1", [uncertain.id, state]);
      const old = await detail(uncertain.workflow_id);
      assert.equal(old.item.state, "reconciliation_required");
      assert.equal(old.actions[0].reconciliation_required, true);
      assert.equal((await summary()).reconciliation_count, 2);
      assert.equal(await releaseClaimBeforePublish({ ...active, reason: "legacy" }), null);
      assert(!await markHostedDispatch(active));
      await db.query("UPDATE pending_actions SET lease_expires_at=NULL WHERE id=$1", [uncertain.id]);
    }
    await db.query("UPDATE pending_actions SET hosted_dispatch_state='reserved' WHERE id=$1", [uncertain.id]);
    await db.query("UPDATE pending_actions SET lease_expires_at=now()+interval '1 minute' WHERE id=$1", [uncertain.id]);
    const marks = await Promise.all([markHostedDispatch(active), markHostedDispatch(active)]);
    assert.equal(marks.filter(Boolean).length, 1);
    assert.equal(await releaseClaimBeforePublish({ ...active, reason: "late" }), null);
    assert.equal((await detail(uncertain.workflow_id)).item.state, "publishing");
    await db.query(`UPDATE pending_actions SET lease_expires_at=now()-interval '1 second',
      expires_at=now()-interval '1 second' WHERE id=$1`, [uncertain.id]);
    assert.equal(await expirePendingActions(), 0);
    assert.equal((await detail(uncertain.workflow_id)).actions[0].reconciliation_required, true);
  }
  assert.equal((await summary()).reconciliation_count, 2);
  assert.equal((await detail(uncertain.workflow_id)).item.state, "reconciliation_required");
  assert.equal((await list("section=follow_up")).total, 2);
  assert.equal((await summary()).pending_count, 3);

  step = "partial publication and exact sibling invalidation";
  const otherBase = await prepare(token.id, "change_set", "d".repeat(40));
  await db.query(`UPDATE pending_actions SET state='applied',resolved_at=clock_timestamp(),
    result_receipt=jsonb_build_object('status','published','commit_sha',repeat('c',40),'audit','private audit')
    WHERE id=$1`, [actions[0].id]);
  assert.equal(await chatDecisionAccess(userId, workspaceId, group.id, actions), "read");
  const resolved = await detail(group.id);
  assert.equal(resolved.item.state, "partial");
  assert.deepEqual(resolved.actions[0].result_receipt, { status: "published", commit_sha: "c".repeat(40) });
  assert(!JSON.stringify(resolved).includes("private"));
  assert.equal((await detail(first.workflow_id)).item.state, "invalidated");
  assert.equal(await chatDecisionAccess(userId, workspaceId, first.workflow_id, [first]), "read");
  const after = await history();
  assert.equal(after.requires_user_input, false);
  assert(!JSON.stringify(after).includes("private diff"));
  assert.equal(after.structured_messages[0].content, "Ordinary message");
  const replay = await buildRunEvents({ contextId: conversation.id, requestId: "test", run: (await listRecentRuns(conversation.id))[0] });
  assert(!JSON.stringify(replay).includes("private diff"));
  assert.equal(replay[0].require_user_input, false);
  assert.equal((await summary()).pending_count, 1);
  assert.equal((await list()).items[0].id, otherBase);
  assert.equal((await list("section=recent")).items.find((x: any) => x.id === guide).state, "invalidated");
  const { currentScope } = await import("../src/services/approval-scope.js");
  const { replacedMcpBase } = await import("../src/db/approval-inbox.js");
  const selected = await currentScope(userId, session);
  assert(selected);
  assert(await replacedMcpBase(selected, guide));
  assert(!await replacedMcpBase(selected, otherBase));

  step = "older MCP publication invalidates a chat sibling on the same base";
  assert.equal(dispatches, 0);
  if (!standalone) {
    const base = "6".repeat(40);
    const sibling = await add((await workflow()).id, base);
    const old = await prepare(token.id, "change_set", base);
    await db.query("UPDATE mcp_proposals SET review_management_id=NULL, review_issuer=NULL WHERE id=$1", [old]);
    assert.equal((await summary()).pending_count, 2);
    const published = await lifecycle.approve({ ownerUserId: userId, proposalId: old, sessionId: session.id,
      requestId: "test-legacy-publication", idempotencyKey: "test-upgrade-publication" });
    assert.equal(published.operation.status, "succeeded");
    assert.equal(dispatches, 1);
    assert.equal((await detail(sibling.workflow_id)).item.state, "invalidated");
    assert.equal((await summary()).pending_count, 1);
  }

  step = "memory eviction, grant rotation and binding change";
  const transient = await prepare(token.id, "guide_change", "d".repeat(40));
  assert.equal((await summary()).pending_count, 2);
  pendingBodies.drop(transient);
  assert.equal((await summary()).pending_count, 1);
  const current = await add((await workflow()).id, "d".repeat(40));
  assert.equal((await summary()).pending_count, 2);
  if (standalone) {
    const { dropReview } = await import("../src/lib/standalone-chat-reviews.js");
    dropReview(current.id);
    assert.equal((await summary()).pending_count, 1);
    assert.equal((await detail(current.workflow_id)).item.state, "invalidated");
    await (await import("../src/db/standalone-proposals.js")).sweepStandaloneProposals(true);
    await (await import("../src/services/pending-action-history.js")).recoverStandaloneChat();
    assert.equal((await summary()).pending_count, 0);
    assert.equal((await summary()).reconciliation_count, 2);
  } else {
    await db.query("UPDATE workspaces SET management_enabled=false WHERE id=$1", [workspaceId]);
    assert.notEqual((await summary()).scope.revision, originalScope.revision);
    assert.equal((await summary()).pending_count, 0);
    assert.equal((await detail(current.workflow_id)).item.state, "invalidated");
    await db.query("UPDATE workspaces SET management_enabled=true,management_version=repeat('8',32) WHERE id=$1", [workspaceId]);
    assert.notEqual((await summary()).scope.revision, originalScope.revision);
    assert.equal(await chatDecisionAccess(userId, workspaceId, current.workflow_id, [current]), "read");
    assert.equal((await summary()).pending_count, 0);
    assert.equal((await summary()).reconciliation_count, 2);
  }
  if (standalone) {
    await db.query("DELETE FROM mcp_connections WHERE id=$1", [connectionId]);
    await db.query("UPDATE standalone_bindings SET config_version='sha256:'||repeat('4',64)");
  } else await db.query("UPDATE github_repositories SET default_branch='changed' WHERE id=$1", [repositoryId]);
  assert.equal((await get("/approvals/chat/" + group.id)).statusCode, 404);
  assert.equal((await list("section=recent")).total, 0);
  assert.notEqual((await list()).scope.revision, originalScope.revision);
  assert.equal((await summary()).reconciliation_count, 0);
  assert.equal(outbound, 0);
  assert.equal(dispatches, standalone ? 0 : 1);
} catch (error) {
  // Avoid raw SQL, ledger or session material, even in a failing test.
  console.error(mode, step, error instanceof Error ? error.name : "error",
    (error as any)?.code ?? (error as any)?.cause?.code ?? "", (error as any)?.stack?.match(/verify-approval-inbox\.ts:\d+/)?.[0]);
  process.exitCode = 1;
} finally {
  globalThis.fetch = network;
  // Pool.end() may resolve before idle sockets disconnect. Let PostgreSQL wait for them.
  for (const [resource, release] of [
    ["app", () => app.close()],
    ["pool", () => close?.()],
    ["database", () => created && admin.query(`DROP DATABASE "${name}"`)],
    ["admin", () => admin.end()],
  ] as const) {
    try { await release(); }
    catch {
      console.error(mode, "approval inbox cleanup failed", resource);
      process.exitCode = 1;
    }
  }
}
if (!process.exitCode) console.log(mode, "approval inbox checks passed");
