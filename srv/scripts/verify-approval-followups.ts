/** Real PostgreSQL, browser decision routes and chat service. No network or provider credentials. */
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import { postgresFixture } from "./postgres-fixture.js";
import type { ChatReviewTarget } from "../src/services/approval-preview.js";
import type { AgentChunk, ChatRequest } from "../src/services/agent.js";
import type { ChatSelection } from "../src/services/model-policy.js";
import { approvalInput, seedApprovalOwner } from "./approval-fixture.js";
import { approvalDetail, queryDetail, toolActivity } from "./tool-detail-fixture.js";

const adminUrl = process.env.STANDALONE_TEST_ADMIN_URL;
if (!adminUrl) throw new Error("STANDALONE_TEST_ADMIN_URL required. Refusing the application database.");
const testDatabase = postgresFixture(adminUrl, "approval_followups");
const dir = await mkdtemp(join(tmpdir(), "approval-followups-"));
const standalone = process.argv.includes("--standalone");
const app = Fastify({ logger: false, disableRequestLogging: true });
const network = globalThis.fetch;
let close: (() => Promise<void>) | undefined;
let stage = "bootstrap";
let successMessage = "";
try {
  const url = await testDatabase.create();
  const origin = "https://app.example.test";
  const keyPath = join(dir, "synthetic.pem");
  if (!standalone) {
    const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    await writeFile(keyPath, key.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  }
  Object.assign(process.env, {
    NODE_ENV: "test", DATABASE_URL: url.href,
    BEANPILOT_DEMO: "0", BEANPILOT_STANDALONE: standalone ? "1" : "0", BEANPILOT_PERSONAL_MODELS: "0",
    OPENAI_API_KEY: standalone ? "" : "synthetic", LLM_MODEL: "fixture-model",
    GITHUB_APP_ID: "123", GITHUB_APP_PRIVATE_KEY_PATH: keyPath,
    FRONTEND_URL: origin, BETTER_AUTH_URL: origin, BETTER_AUTH_TRUSTED_ORIGINS: origin, SITE_URL: origin,
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), AGENT_CORE_URL: "https://core.example.test",
    LEDGER_RUNTIME_SECRET: randomBytes(32).toString("hex"), MCP_PUBLIC_BASE_URL: origin + "/api/mcp",
    RATE_LIMIT_PENDING_ACTION_MAX: "1000",
  });
  const pool = await import("../src/db/pool.js");
  close = pool.closePool;
  await (await import("../src/db/migrate.js")).migrateDatabase();
  const db = pool.getPool();
  const { config } = await import("../src/config.js");
  const { auth } = await import("../src/lib/auth.js");
  const { createConversation } = await import("../src/db/conversations.js");
  const { appendConversationMessage, listConversationMessages, textBlock } = await import("../src/db/conversation-messages.js");
  const { claimApprovalFollowup, enqueueApprovalFollowup } = await import("../src/db/approval-followups.js");
  const { listRecentRuns, expireInterruptedChatRuns, markRunSucceeded, RunClosed } = await import("../src/db/agent-runs.js");
  const { getDb } = await import("../src/db/drizzle.js");
  const { createPendingAction, createWorkflow, getPendingAction, listActivePendingActions } = await import("../src/db/workflows.js");
  const { ChatRequestApplicationService, defaultChatRequestApplicationDependencies: defaults } = await import("../src/services/chat-request.js");
  const { createFollowupWorker, processNextFollowup } = await import("../src/services/approval-followups.js");
  const { modelScope, modelTargetId, followupSelection } = await import("../src/services/model-policy.js");
  const { chatGuide } = await import("../src/services/guide-context.js");
  const { validatedChatHistory } = await import("../src/services/chat-completion.js");
  const userId = "owner-1", workspaceId = "workspace-1", session = { id: "session", userId };
  let target: ChatReviewTarget;
  if (standalone) {
    config.modelHistory.present = true;
    await db.query(`INSERT INTO "user" (id,name,email) VALUES ('owner-1','owner','fixture@example.test');
      INSERT INTO workspaces(id,name,storage_kind,management_enabled) VALUES ('workspace-1','Fixture','standalone',true);
      INSERT INTO workspace_members(id,user_id,workspace_id,role) VALUES ('member','owner-1','workspace-1','owner');
      INSERT INTO standalone_bindings(workspace_id,owner_user_id,source_id,branch,config_version)
        VALUES ('workspace-1','owner-1','sha256:'||repeat('c',64),'main','sha256:'||repeat('e',64))`);
    const owner = await (await import("../src/db/standalone.js")).getStandaloneOwner();
    assert(owner);
    target = { owner: userId, branch: owner.binding.branch, managementId: owner.workspace.managementVersion,
      deployment: owner.binding };
  } else {
    ({ target } = await seedApprovalOwner(db));
  }
  await db.query(`INSERT INTO "session" (id,"userId","expiresAt",token) VALUES ($1,$2,NOW()+INTERVAL '1 hour',$3)`,
    [session.id, userId, randomUUID()]);
  Object.assign(auth.api, { getSession: async () => ({ user: { id: userId }, session }) });
  let wakes = 0;
  await app.register((await import("../src/routes/approvals.js")).default);
  await app.register((await import("../src/routes/conversations.js")).default);
  await app.register((await import("../src/routes/pending-actions.js")).default, { wakeFollowups: () => { wakes++; } });
  const csrf = randomUUID();
  const headers = { origin, cookie: "mcp_csrf=" + csrf, "x-csrf-token": csrf };
  const post = (id: string, verb = "confirm") => app.inject({
    method: "POST", url: `/pending-actions/${id}/${verb}`, headers, payload: { idempotency_key: randomUUID() },
  });
  const history = (id: string) => app.inject({ method: "GET", headers, url: `/conversations/${id}/history` });
  const progress = async (id: string): Promise<{ states: { workflow_id: string; state: string }[]; revision: string }> => {
    const response = await app.inject({ method: "GET", headers, url: `/conversations/${id}/history?after=0&limit=1` });
    assert.equal(response.statusCode, 200);
    const { publication_states, history_page } = response.json();
    return { states: publication_states, revision: history_page.revision };
  };
  let observePublishing: (() => Promise<void>) | undefined;
  let publishCount = 0;
  let transportCalls = 0;
  let modelStream: ((body: ChatRequest, signal: AbortSignal) => Response) | undefined;
  let publish: "ok" | "uncertain" | "conflict" = "ok";
  let head = "a".repeat(40);
  let domain = "model.example.test";
  globalThis.fetch = async (input, init) => {
    const path = String(input);
    if (path.endsWith("/capabilities")) return Response.json({ version: 1, standalone, builtin_domain: domain });
    if (path.endsWith("/app/installations/2001")) return Response.json({
      id: 2001, account: { id: 1001, login: "fixture" }, target_type: "User", repository_selection: "selected",
      permissions: { contents: "write" }, suspended_at: null,
    });
    if (path.includes("/installation/repositories")) return Response.json({ repositories: [{
      id: 3001, full_name: "fixture/repository-1", owner: { login: "fixture" }, default_branch: "main", private: true,
    }] });
    const body = JSON.parse(String(init?.body));
    if (path.endsWith("/agent/v1/builtin/chat") && modelStream) {
      assert(init?.signal && !init.signal.aborted);
      transportCalls++;
      return modelStream(body, init.signal);
    }
    if (path.endsWith("/access_tokens")) return Response.json({
      token: "fixture-installation-token", expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      permissions: body.permissions, repositories: body.repository_ids?.map((id: number) => ({ id })),
    }, { status: 201 });
    if (path.endsWith("/check-batch")) return Response.json({ status: "ok" });
    if (!path.endsWith(standalone ? "/ledger/v1/execute" : "/agent/actions/apply")) throw new Error("Unexpected network");
    publishCount++;
    await observePublishing?.();
    const outcome = publish;
    if (outcome === "uncertain") throw new Error("No response after dispatch");
    if (outcome === "conflict") return Response.json({
      status: "error", publication_outcome: "not_published", error: { code: "CONCURRENT_REVISION" },
    }, { status: 409 });
    head = randomBytes(20).toString("hex");
    return Response.json({ status: "ok", receipt: {
      status: "published", commit_sha: head, branch: target.branch,
      operation_id: standalone ? body.execution_id : body.pending_action_id,
    } });
  };
  const scope = await modelScope(userId);
  const selected: ChatSelection = {
    ...scope, source: standalone ? "personal" : "builtin", provider: standalone ? "openai" : "builtin", domain,
    model: config.llmModel, credential_version: standalone ? randomUUID() : "", revision: randomUUID(),
  };
  const question = "Record and check the new total", answer = "Explanation before approval.";
  let next: "answer" | "second" | "fail" | "late-answer" | "late-preview" = "answer";
  let available = true;
  const requests: ChatRequest[] = [];
  const snapshot = (req: ChatRequest, text: string): AgentChunk => ({
    type: "history_snapshot", run_id: req.agent_run_id!, messages: [
      ...req.messages, ...(req.query === null ? [] : [{ role: "user", content: req.query }]),
      { role: "assistant", content: text },
    ],
  });
  const preview = async (after: unknown): Promise<AgentChunk> => {
    const prepared = await approvalInput(target, { base: head });
    return { type: "approval_required", pending_action: prepared.opaquePayload, after_publication: after };
  };
  const runNext = () => processNextFollowup(app.log, {
    ...defaults, loadGuide: chatGuide, checkStandaloneWorkspace: async () => "ready",
    selectRecipient: async (owner, id, choice) => {
      if (!available) return null;
      if (!standalone) return followupSelection(owner, id, choice);
      return choice.id === modelTargetId(selected) && choice.revision === selected.revision ? selected : null;
    },
    async *dispatchChat(req) {
      requests.push(req);
      assert.equal(req.toolDetailVersion, standalone && config.retainToolDetails ? 1 : undefined);
      const run = req.agent_run_id!;
      if (next === "answer" && req.toolDetailVersion) {
        yield toolActivity(run, 1, "started");
        yield toolActivity(run, 2, "completed");
        yield queryDetail(run);
      }
      if (next === "fail") throw new Error("Synthetic provider failure");
      if (next === "late-answer" || next === "late-preview") {
        assert(req.conversation.id);
        await db.query("UPDATE agent_runs SET updated_at=now()-INTERVAL '10 minutes' WHERE id=$1", [req.agent_run_id]);
        await expireInterruptedChatRuns();
        await appendConversationMessage({ conversationId: req.conversation.id, role: "user", source: "user",
          content: "Later turn", blocks: [textBlock("Later turn")] });
      }
      if (next === "second" && req.toolDetailVersion) yield toolActivity(run, 3, "started", "prepare_change_set");
      if (next === "second" || next === "late-preview") yield await preview("finished_on_publication");
      if (next === "second" && req.toolDetailVersion) {
        yield toolActivity(run, 4, "completed", "prepare_change_set");
        yield approvalDetail(run);
      }
      yield snapshot(req, next === "second" ? "The second batch requires review." : "Completed remaining work.");
    },
  });
  async function prepare(after: unknown = "remaining_work", unbound = false, details = false) {
    const conversation = await createConversation(userId, "Fixture");
    assert(conversation);
    const contextId = conversation.id;
    await db.query(`INSERT INTO model_selections
      (workspace_id,user_id,binding_id,conversation_id,source,provider,domain,model,credential_version,revision)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [workspaceId, userId, scope.bindingId, contextId,
      selected.source, selected.provider, selected.domain, selected.model, selected.credential_version, selected.revision]);
    const service = new ChatRequestApplicationService({
      ...defaults, chooseModel: async () => unbound ? undefined : selected, checkStandaloneWorkspace: async () => "ready",
      async *dispatchChat(req) {
        const run = req.agent_run_id!;
        if (details) {
          assert.equal(req.toolDetailVersion, 1);
          yield toolActivity(run, 1, "started");
          yield toolActivity(run, 2, "completed");
          yield queryDetail(run);
          yield queryDetail(run);
          yield toolActivity(run, 3, "started", "prepare_change_set");
        }
        yield await preview(after);
        if (details) {
          yield toolActivity(run, 4, "completed", "prepare_change_set");
          yield { ...approvalDetail(run), workflow_id: "untrusted", opaque_payload: { signature: "untrusted" } };
        }
        yield snapshot(req, answer);
      },
    });
    const result = await service.handle({ userId, contextId, message: question, requestId: randomUUID(),
      asOf: "2026-01-03", logger: app.log, logContext: {}, allowToolDetails: details });
    assert.equal(result.kind, "stream");
    const events = [];
    for await (const event of result.events) events.push(event);
    assert(!JSON.stringify(events).includes("after_publication"));
    assert.doesNotMatch(JSON.stringify(events), /stored_tool_run/);
    const approvalIndex = events.findIndex(event => event.type === "approval_required");
    const readyIndex = events.findIndex(event => event.state === "waiting_for_review");
    assert(readyIndex >= 0 && approvalIndex > readyIndex);
    assert(approvalIndex < events.findIndex(event => event.type === "run_status"));
    assert(Number.isFinite(Date.parse(String(events[approvalIndex].now))));
    assert(!JSON.stringify(events).includes("private commit"));
    const approval = events[approvalIndex].pending_action as { display_summary: { review: { title: string } } };
    assert.equal(approval.display_summary.review.title, "Synthetic review");
    const [action] = await listActivePendingActions(contextId);
    assert(action, "expected a real persisted approval");
    if (details) {
      const live = events.filter(event => event.type === "tool_detail");
      assert.equal(live.length, 2);
      assert.equal(live[1].outcome, "approval_required");
      assert.equal(live[1].workflow_id, action.workflow_id);
      assert.doesNotMatch(JSON.stringify(live), /private directive|private diff|execution_spec|signature|untrusted/);
      assert.doesNotMatch(JSON.stringify(events.filter(event => event.type !== "tool_detail")), /FixtureOnly|SELECT account/);
      if (standalone) {
        const frames = events.filter(event => event.type === "run_status" || event.type === "history_snapshot");
        assert.equal(frames.length, 2);
        for (const event of frames) {
          const runs = event.agent_runs as { id: string; activities: { sequence: number; display_args: object }[] }[];
          assert.deepEqual(runs[0].activities.map(a => a.sequence), [1, 2, 3, 4]);
          assert.deepEqual(runs[0].activities.map(a => a.display_args),
            [{}, { detail_start_sequence: 1 }, {}, { detail_start_sequence: 3 }]);
          if (event.type === "run_status") assert.deepEqual(event.run, runs[0]);
        }
      }
    }
    const [user, response] = await listConversationMessages(contextId);
    assert.deepEqual(response.blocks.map(block => block.type), ["markdown", "pending_action_summary"]);
    assert.equal(response.content, answer);
    return { id: action.id, workflow: action.workflow_id, contextId, messageId: user.id };
  }

  stage = "owner-only tool history";
  const first = await prepare("remaining_work", false, true);
  const [original] = await listRecentRuns(first.contextId);
  const toolUrl = `/conversations/${first.contextId}/runs/${original.id}/tool-details`;
  const readDetails = (url = toolUrl) => app.inject({ method: "GET", headers, url });
  const toolHistory = await readDetails();
  assert.equal(toolHistory.statusCode, standalone ? 200 : 404);
  const stored = await db.query("SELECT details FROM agent_run_tool_details WHERE run_id=$1", [original.id]);
  assert.equal(stored.rowCount, standalone ? 1 : 0);
  const firstRef = { id: original.id, workflow_id: first.workflow, status: "succeeded" };
  for (const url of ["/conversations", `/conversations/${first.contextId}/history`,
    `/conversations/${first.contextId}/history?after=0&limit=1`]) {
    const response = await readDetails(url);
    assert.equal(response.statusCode, 200);
    assert.doesNotMatch(response.body, /FixtureOnly|SELECT account|tool_detail/);
    if (standalone && url.endsWith("/history")) {
      assert.deepEqual(response.json().structured_messages[1].stored_tool_run, firstRef);
      assert.doesNotMatch(JSON.stringify(response.json().messages), /stored_tool_run/);
    } else assert.doesNotMatch(response.body, /stored_tool_run/);
  }
  if (standalone) {
    assert.equal(toolHistory.headers["cache-control"], "no-store");
    assert.deepEqual(toolHistory.json(), { run_id: original.id, tool_details: [
      queryDetail(original.id), { ...approvalDetail(original.id), workflow_id: first.workflow },
    ] });
    assert.deepEqual(stored.rows[0].details, toolHistory.json().tool_details);
    const activities = async () => (await history(first.contextId)).json().agent_runs[0].activities;
    assert.deepEqual((await activities()).map((a: { sequence: number }) => a.sequence), [1, 2, 3, 4]);
    assert.deepEqual((await activities()).map((a: { display_args: object }) => a.display_args),
      [{}, { detail_start_sequence: 1 }, {}, { detail_start_sequence: 3 }]);
    const other = await createConversation(userId, "Other");
    assert(other);
    assert.equal((await readDetails(toolUrl.replace(first.contextId, other.id))).statusCode, 404);
    assert.equal((await readDetails(toolUrl.replace(original.id, randomUUID()))).statusCode, 404);
    assert.equal((await app.inject({ method: "GET", url: toolUrl,
      headers: { ...headers, authorization: "Bearer mock" } })).statusCode, 404);
    Object.assign(config, { retainToolDetails: false });
    assert.equal((await readDetails()).statusCode, 404);
    assert.deepEqual(await activities(), []);
    assert.doesNotMatch((await history(first.contextId)).body, /stored_tool_run/);
    Object.assign(config, { retainToolDetails: true });
  }
  stage = "inline and detail race";
  const detail = await app.inject({ method: "GET", headers, url: "/approvals/chat/" + first.workflow });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.json().item.state, "active");
  assert.equal((await app.inject({ method: "POST", url: "/pending-actions/" + first.id + "/confirm", payload: {} })).statusCode, 403);
  const decisions = await Promise.all([post(first.id), post(first.id)]);
  if (!decisions.some(r => r.statusCode === 200)) console.error("Decision status codes", publishCount,
    decisions.map(r => [r.statusCode, r.json().error?.code ?? r.json().code]));
  assert(decisions.some(r => r.statusCode === 200), "no confirmation succeeded");
  assert.equal(publishCount, 1);
  assert.equal(wakes, 1);
  assert.equal(requests.length, 0, "confirmation does not call the model");
  assert(!decisions.some(r => /private directive|private diff|execution_spec|next_intent_summary/.test(r.body)));
  const queued = await listRecentRuns(first.contextId);
  assert.equal(queued[0].status, "queued");
  assert.equal(queued[0].triggering_message_id, first.messageId);
  assert.equal(queued[0].triggering_action_id, first.id);

  stage = "lost response and durable recovery";
  const applied = await getPendingAction(first.id);
  assert(applied);
  await enqueueApprovalFollowup(getDb(), applied);
  await db.query("DELETE FROM conversation_messages WHERE conversation_id=$1 AND source='pending_action_resolution'", [first.contextId]);
  assert.deepEqual((await Promise.all([runNext(), runNext()])).sort(), [false, true]);
  assert.equal(requests.length, 1);
  const continued = requests[0];
  assert.equal(continued.query, null);
  assert.equal(continued.resume_after_publication?.commit_sha, head);
  assert.equal(continued.as_of, "2026-01-03");
  assert.equal(continued.conversation.id, first.contextId);
  assert.notEqual(continued.conversation.workflow_id, first.workflow);
  assert.equal(continued.uploaded_files, undefined);
  assert.doesNotMatch(JSON.stringify(continued.messages), /FixtureOnly|SELECT account|tool_detail|stored_tool_run/);
  assert.deepEqual(continued.messages.map(m => (m as { role: string }).role), ["user", "assistant", "system", "assistant"]);
  assert.deepEqual(continued.messages[0], { role: "user", content: question });
  assert.equal((await listRecentRuns(first.contextId))[0].status, "succeeded");
  const delivered = (await history(first.contextId)).json();
  assert.deepEqual(delivered.structured_messages.map((row: {source: string}) => row.source),
    ["user", "agent", "ui_action", "pending_action_resolution", "agent"]);
  assert.equal(delivered.structured_messages[1].content, answer);
  assert.equal(delivered.structured_messages[4].content, "Completed remaining work.");
  if (standalone) {
    const savedFollowup = await readDetails(toolUrl.replace(original.id, continued.agent_run_id!));
    assert.deepEqual(savedFollowup.json().tool_details, [queryDetail(continued.agent_run_id!)]);
    assert.deepEqual(delivered.structured_messages[4].stored_tool_run,
      { id: continued.agent_run_id, workflow_id: continued.conversation.workflow_id, status: "succeeded" });
    // Evict the user choice as on a restart. Its durable row is intentionally
    // bodyless and must never be treated as permission to invent a new click.
    const { retainBody, readBody } = await import("../src/lib/standalone-chat-memory.js");
    const ui = (await listConversationMessages(first.contextId))[2];
    assert(readBody(ui.id));
    const content = "x".repeat(512 * 1024);
    for (let i = 0; i < 33; i++) retainBody(randomUUID(), { blocks: [], content });
    assert(!readBody(ui.id));
    assert.deepEqual((await readDetails()).json(), toolHistory.json(), "no preview reconstruction after eviction");
  }
  assert.equal((await post(first.id)).statusCode, 200);
  assert.equal((await listConversationMessages(first.contextId)).length, 5);
  assert.equal((await post(first.id, "discard")).statusCode, 409);
  assert.equal(await runNext(), false);
  assert.equal(publishCount, 1);
  assert.equal(requests.length, 1);
  for (const bad of [
    { ...snapshot(continued, "x"), run_id: randomUUID() },
    snapshot({ ...continued, query: question }, "duplicate"),
    snapshot({ ...continued, messages: continued.messages.slice(1) }, "lost"),
  ]) assert.throws(() => validatedChatHistory(bad, continued, false));

  if (standalone) {
    stage = "bodyless assistant locators outside the recent 20 runs";
    assert(scope.binding);
    const { storedToolRunsForMessages, retainToolDetails } = await import("../src/db/tool-details.js");
    const conversation = await createConversation(userId, "Long conversation");
    assert(conversation);
    const conversationId = conversation.id;
    const owner = { userId, workspaceId, binding: scope.binding, conversationId };
    const workflow = await createWorkflow({ conversationId, workspaceId, protocolMode: "pending_action" });
    await db.query(`INSERT INTO conversation_messages(id,conversation_id,sequence,role,source)
      SELECT 'page-message-'||i,$1,i,'assistant','agent' FROM generate_series(1,23) i`, [conversationId]);
    await db.query(`INSERT INTO agent_runs(id,conversation_id,workflow_id,status,final_assistant_message_id,created_at)
      SELECT 'page-run-'||i,$1,$2,CASE WHEN i=23 THEN 'failed' ELSE 'succeeded' END,'page-message-'||i,
        NOW() - (24-i)*INTERVAL '1 minute' FROM generate_series(1,23) i`, [conversationId, workflow.id]);
    for (const runId of ["page-run-1", "page-run-23"]) {
      await retainToolDetails({ ...owner, runId }, workflow.id, [queryDetail(runId)]);
    }
    await db.query("UPDATE agent_runs SET workflow_id=NULL WHERE id='page-run-23'");
    const url = `/conversations/${conversationId}/history?after=0&limit=2`;
    const old = await readDetails(url);
    assert.equal(old.statusCode, 200);
    assert.equal(old.headers["cache-control"], "no-store");
    assert.doesNotMatch(old.body, /FixtureOnly|SELECT account|tool_details/);
    const { structured_messages: messages, agent_runs: recent } = old.json();
    assert.equal(recent.length, 20);
    assert(!recent.some((run: { id: string }) => run.id === "page-run-1"));
    assert.equal(messages.length, 2);
    assert.equal(messages[0].content, null);
    const ref = { id: "page-run-1", workflow_id: workflow.id, status: "succeeded" };
    assert.deepEqual(messages[0].stored_tool_run, ref);
    assert(!("stored_tool_run" in messages[1]));
    const pageDetails = await readDetails(`/conversations/${conversationId}/runs/${ref.id}/tool-details`);
    assert.deepEqual(pageDetails.json().tool_details, [queryDetail(ref.id)]);
    const last = await readDetails(`/conversations/${conversationId}/history?after=22&limit=1`);
    assert.deepEqual(last.json().structured_messages[0].stored_tool_run,
      { id: "page-run-23", workflow_id: null, status: "failed" });
    assert.doesNotMatch(JSON.stringify(await listConversationMessages(conversationId)), /stored_tool_run/);
    const ids = messages.map((message: { id: string }) => message.id);
    assert.deepEqual(await storedToolRunsForMessages(owner, session.id, ids), new Map([[messages[0].id, ref]]));
    for (const patch of [{ conversationId: first.contextId }, { binding: { ...owner.binding, branch: "other" } }]) {
      assert.equal((await storedToolRunsForMessages({ ...owner, ...patch }, session.id, ids)).size, 0);
    }
    assert.equal((await storedToolRunsForMessages(owner, "stale", ids)).size, 0);
    const bearer = await app.inject({ method: "GET", headers: { ...headers, authorization: "Bearer mock" }, url });
    assert.equal(bearer.statusCode, 404);
    Object.assign(config, { retainToolDetails: false });
    assert.doesNotMatch((await readDetails(url)).body, /stored_tool_run|detail_start_sequence/);
    Object.assign(config, { retainToolDetails: true });
    await db.query("UPDATE conversations SET standalone_binding_id=NULL WHERE id=$1", [conversationId]);
    assert.equal((await readDetails(url)).statusCode, 404);
    assert.equal((await storedToolRunsForMessages(owner, session.id, ids)).size, 0);
  }

  stage = "ordinary completions, revisions and explicit non-publication";
  for (const flag of ["finished_on_publication", null, true, "unknown"]) {
    const single = await prepare(flag);
    assert.equal((await post(single.id)).statusCode, 200);
    assert.equal(await runNext(), false);
    assert.equal((await listRecentRuns(single.contextId)).length, 1);
    assert.equal((await listConversationMessages(single.contextId))[1].content, answer);
  }
  const interruptReceipt = async (send: () => Promise<{ statusCode: number }>) => {
    // This verifier creates a private database per invocation.
    await db.query(`CREATE FUNCTION abort_resolution() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'synthetic interruption'; END $$;
      CREATE TRIGGER abort_resolution BEFORE INSERT ON conversation_messages
      FOR EACH ROW WHEN (NEW.source = 'pending_action_resolution') EXECUTE FUNCTION abort_resolution()`);
    try {
      assert.equal((await send()).statusCode, 500);
    } finally {
      await db.query("DROP TRIGGER abort_resolution ON conversation_messages; DROP FUNCTION abort_resolution()");
    }
  };
  stage = "ordinary publication survives a failed receipt write and a restart";
  const interrupted = await prepare("finished_on_publication");
  const attempts = publishCount, calls = requests.length;
  const during: Awaited<ReturnType<typeof progress>>[] = [];
  observePublishing = async () => { during.push(await progress(interrupted.contextId)); };
  await interruptReceipt(() => post(interrupted.id));
  observePublishing = undefined;
  assert.deepEqual(during[0].states, [{ workflow_id: interrupted.workflow, state: "publishing" }]);
  assert.equal((await getPendingAction(interrupted.id))?.state, "applied");
  assert.equal((await listConversationMessages(interrupted.contextId)).at(-1)?.source, "ui_action");
  const waiting = await progress(interrupted.contextId);
  assert.deepEqual(waiting.states, [{ workflow_id: interrupted.workflow, state: "confirming_receipt" }]);
  assert.notEqual(waiting.revision, during[0].revision);
  const restartWorker = async () => {
    const worker = createFollowupWorker(app.log);
    worker.start();
    await worker.stop();
  };
  await Promise.all([restartWorker(), restartWorker()]);
  const recovered = await progress(interrupted.contextId);
  assert.deepEqual(recovered.states, []);
  assert.notEqual(recovered.revision, waiting.revision);
  assert.deepEqual((await listConversationMessages(interrupted.contextId)).map(row => row.source),
    ["user", "agent", "ui_action", "pending_action_resolution"]);
  assert.equal(publishCount, attempts + 1);
  assert.equal(requests.length, calls);
  assert.equal(await runNext(), false);
  if (!standalone) {
    stage = "expired pre-dispatch reservation has a negative result";
    const expired = await prepare();
    const { claimPendingAction, markHostedDispatch } = await import("../src/db/workflows.js");
    const claim = await claimPendingAction({ actionId: expired.id, workspaceId, userId, resolutionIdempotencyKey: randomUUID() });
    assert(claim.action?.claim_id);
    await db.query("UPDATE pending_actions SET lease_expires_at = now() - interval '1 minute' WHERE id=$1", [expired.id]);
    await restartWorker();
    assert.equal((await getPendingAction(expired.id))?.failure_code, "NOT_DISPATCHED");
    assert.equal((await listConversationMessages(expired.contextId)).at(-1)?.source, "pending_action_resolution");
    assert(!await markHostedDispatch({ workspaceId, actionId: expired.id, claimId: claim.action.claim_id }));
    assert.equal(publishCount, attempts + 1);
    stage = "legacy grant verified for publication retires stale siblings";
    const legacy = await prepare("finished_on_publication");
    const sibling = await prepare();
    await db.query("UPDATE pending_actions SET review_management_id=NULL WHERE id=$1", [legacy.id]);
    assert.equal((await post(legacy.id)).statusCode, 200);
    const stale = await app.inject({ method: "GET", headers, url: "/approvals/chat/" + sibling.workflow });
    assert.equal(stale.json().item.state, "invalidated");
    assert.equal((await post(sibling.id)).statusCode, 409);
    assert.equal(publishCount, attempts + 2);
  }
  for (const verb of ["discard", "request-changes"]) {
    const single = await prepare();
    stage = "atomic " + verb;
    await interruptReceipt(() => post(single.id, verb));
    assert.equal((await getPendingAction(single.id))?.state, "active");
    assert.equal((await listConversationMessages(single.contextId)).length, 2);
    assert.equal((await post(single.id, verb)).statusCode, 200);
    assert.equal((await post(single.id)).statusCode, 409);
    const receipts = async () => (await listConversationMessages(single.contextId)).slice(2).map(row => row.source);
    assert.deepEqual(await receipts(), ["ui_action", "pending_action_resolution"]);
    if (!standalone) await db.query(`DELETE FROM conversation_messages WHERE conversation_id=$1
      AND source IN ('ui_action','pending_action_resolution')`, [single.contextId]);
    assert.equal((await post(single.id, verb)).statusCode, verb === "request-changes" ? 409 : 200);
    assert.deepEqual(await receipts(), ["ui_action", "pending_action_resolution"]);
    assert.equal(await runNext(), false);
  }
  publish = "conflict";
  assert.equal((await post((await prepare()).id)).statusCode, 409);
  assert.equal(await runNext(), false);
  publish = "ok";

  stage = "separately approved second batch";
  const separate = await prepare();
  const before = publishCount;
  next = "second";
  assert.equal((await post(separate.id)).statusCode, 200);
  assert(await runNext());
  const [second] = await listActivePendingActions(separate.contextId);
  assert(second);
  assert.notEqual(second.workflow_id, separate.workflow);
  if (standalone) {
    const response = await readDetails(`/conversations/${separate.contextId}/runs/${second.creating_run_id}/tool-details`);
    assert.deepEqual(response.json().tool_details, [{ ...approvalDetail(second.creating_run_id!), workflow_id: second.workflow_id }]);
  }
  assert.equal(publishCount, before + 1);
  assert.equal((await post(second.id)).statusCode, 200);
  assert.equal(publishCount, before + 2);
  assert.equal(await runNext(), false);
  next = "answer";

  stage = "recipient changed, later turn, narrower scope, failed and interrupted work";
  for (const change of ["recipient", "conversation", "scope", "provider", "interrupted"]) {
    const item = await prepare();
    assert.equal((await post(item.id)).statusCode, 200);
    const sent: number = requests.length;
    const publications: number = publishCount;
    if (change === "recipient") { domain = "new.example.test"; available = !standalone; }
    if (change === "scope") await db.query("UPDATE conversations SET tag='new' WHERE id=$1", [item.contextId]);
    if (change === "conversation") await appendConversationMessage({ conversationId: item.contextId,
      role: "user", content: "later", source: "user", blocks: [textBlock("later")] });
    if (change === "provider") next = "fail";
    if (change === "interrupted") {
      const crashed = await claimApprovalFollowup();
      assert(crashed);
      await db.query("UPDATE agent_runs SET updated_at=now()-INTERVAL '10 minutes' WHERE id=$1", [crashed.id]);
      await restartWorker();
    } else assert(await runNext());
    const [run] = await listRecentRuns(item.contextId);
    assert.equal(run.status, "failed");
    assert.equal(run.failure_code, ["provider", "interrupted"].includes(change) ? "POST_APPROVAL_FAILED" : "POST_APPROVAL_PAUSED");
    assert.equal(requests.length, sent + Number(change === "provider"));
    assert.equal((await getPendingAction(item.id))?.state, "applied");
    assert.equal(await runNext(), false);
    assert.equal(publishCount, publications);
    available = true; domain = selected.domain; next = "answer";
  }
  stage = "old worker cannot write after recovery";
  for (const late of ["late-answer", "late-preview"] as const) {
    const item = await prepare();
    assert.equal((await post(item.id)).statusCode, 200);
    next = late;
    assert(await runNext());
    const [closed] = await listRecentRuns(item.contextId);
    assert.equal(closed.failure_code, "POST_APPROVAL_FAILED");
    await assert.rejects(markRunSucceeded({ runId: closed.id }), RunClosed);
    assert.equal((await listConversationMessages(item.contextId)).at(-1)?.content, "Later turn");
    assert.equal((await listActivePendingActions(item.contextId)).length, 0);
    assert.equal(await runNext(), false);
  }
  next = "answer";
  if (!standalone) {
    stage = "a legacy chat cannot delegate to an unverified recipient";
    const legacy = await prepare("remaining_work", true);
    const previousRequests: number = requests.length;
    assert.equal((await post(legacy.id)).statusCode, 200);
    assert(await runNext());
    assert.equal(requests.length, previousRequests);
    assert.equal((await listRecentRuns(legacy.contextId))[0].failure_code, "POST_APPROVAL_PAUSED");

    stage = "four heartbeat-only streams time out, the fifth runs, and shutdown cancels in-flight reads";
    const queued: Awaited<ReturnType<typeof prepare>>[] = [];
    for (let i = 0; i < 5; i++) {
      const item = await prepare();
      assert.equal((await post(item.id)).statusCode, 200);
      queued.push(item);
    }
    let active = 0, peak = 0, aborted = 0;
    const reading = new Set<AbortSignal>();
    const completed = queued[4];
    modelStream = (body, signal) => {
      if (body.conversation.id === completed.contextId) {
        return new Response(`data: ${JSON.stringify(snapshot(body, "Fifth answer"))}\n\ndata: [DONE]\n\n`);
      }
      return new Response(new ReadableStream({
        start(controller) {
          peak = Math.max(peak, ++active);
          // Fill the queue. The first pull confirms the reader consumed a heartbeat.
          controller.enqueue(Buffer.from(": keep-alive\n\n"));
          const heartbeat = setInterval(() => controller.enqueue(Buffer.from(": keep-alive\n\n")), 20);
          signal.addEventListener("abort", () => {
            clearInterval(heartbeat);
            active--;
            aborted++;
            controller.error(signal.reason);
          }, { once: true });
        },
        pull() { reading.add(signal); },
      }));
    };
    const eventually = async (phase: string, check: () => Promise<boolean>) => {
      for (let i = 0; i < 200; i++) {
        if (await check()) return;
        await delay(25);
      }
      stage = `follow-up ${phase} (calls=${transportCalls}, active=${active}, aborted=${aborted})`;
      assert.fail("Worker did not make progress");
    };
    // The worker's deadline includes database preparation. Start the four real
    // stream timers together so slow setup cannot expire a run before dispatch.
    const timeoutMs = 1000;
    const worker = createFollowupWorker(app.log, timeoutMs);
    const published = publishCount;
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const deadlines: AbortController[] = [];
    const clock = mock.method(AbortSignal, "timeout", (ms: number) => {
      if (ms !== timeoutMs || deadlines.length >= 4) return timeout(ms);
      const deadline = new AbortController();
      deadlines.push(deadline);
      return deadline.signal;
    });
    try {
      worker.start();
      for (let i = 0; i < 4; i++) worker.wake();
      await eventually("first heartbeats", async () => reading.size === 4);
      assert.equal(deadlines.length, 4);
      assert.equal(active, 4);
      assert.equal(transportCalls, 4);
      for (const deadline of deadlines) {
        const timer = timeout(timeoutMs);
        timer.addEventListener("abort", () => deadline.abort(timer.reason), { once: true });
      }
      await eventually("fifth answer", async () => (await listRecentRuns(completed.contextId))[0].status === "succeeded");
      await eventually("timeouts", async () => aborted === 4);
      for (const signal of reading) assert.equal(signal.reason?.name, "TimeoutError");
    } finally {
      clock.mock.restore();
      await worker.stop();
    }
    assert.equal(peak, 4);
    assert.equal(publishCount, published);
    assert.equal((await listConversationMessages(completed.contextId)).at(-1)?.content, "Fifth answer");
    const closing = await prepare();
    assert.equal((await post(closing.id)).statusCode, 200);
    const longRun = createFollowupWorker(app.log);
    longRun.start();
    try {
      await eventually("shutdown setup", async () => active === 1);
    } finally { await longRun.stop(); }
    assert.equal(aborted, 5);
    assert.equal(transportCalls, 6);
    for (const item of [...queued.slice(0, 4), closing]) {
      assert.equal((await listRecentRuns(item.contextId))[0].failure_code, "POST_APPROVAL_FAILED");
      assert.equal((await getPendingAction(item.id))?.state, "applied");
      assert.equal((await listConversationMessages(item.contextId)).at(-1)?.source, "pending_action_resolution");
    }
    assert.equal(await runNext(), false);
    assert.equal(publishCount, published + 1);
    modelStream = undefined;

    stage = "exact legacy batch membership and concurrent decisions";
    const conversation = await createConversation(userId, "Legacy group");
    assert(conversation);
    const newGroup = async () => {
      const workflow = await createWorkflow({ conversationId: conversation.id, workspaceId, protocolMode: "pending_action" });
      const group = await Promise.all([0, 1].map(async () => (await createPendingAction({
        conversationId: conversation.id, workspaceId, workflowId: workflow.id, ...await approvalInput(target, { base: head }),
      })).action));
      const members = group.map(({ id, payload_digest }) => ({ id, payload_digest }));
      const decide = (verb: string, proof = members) => app.inject({
        method: "POST", url: `/workflows/${workflow.id}/${verb}-all`, headers, payload: { reviewed_members: proof },
      });
      const state = async () => (await app.inject({
        method: "GET", headers, url: "/approvals/chat/" + workflow.id,
      })).json().item.state;
      return { members, group, decide, state };
    };
    const { members, group, decide } = await newGroup();
    assert.equal((await post(group[0].id)).statusCode, 409);
    for (const proof of [members.slice(0, 1), [members[1], members[1]], [members[0], { ...members[1], payload_digest: "new" }]]) {
      assert.equal((await decide("confirm", proof)).statusCode, 409);
    }
    await interruptReceipt(() => decide("request-changes"));
    for (const action of group) assert.equal((await getPendingAction(action.id))?.state, "active");
    assert.equal((await listConversationMessages(conversation.id)).length, 0);
    const race = await Promise.all([decide("request-changes"), decide("discard")]);
    assert.deepEqual(race.map(r => r.statusCode).sort(), [200, 409]);
    assert.equal((await getPendingAction(group[0].id))?.state, (await getPendingAction(group[1].id))?.state);
    const decided = race[0].statusCode === 200 ? "request-changes" : "discard";
    await db.query("DELETE FROM conversation_messages WHERE conversation_id=$1", [conversation.id]);
    assert.equal((await decide(decided, members.slice(0, 1))).statusCode, 409);
    assert.equal((await listConversationMessages(conversation.id)).length, 0);
    assert.equal((await decide(decided)).statusCode, 409);
    assert.deepEqual((await listConversationMessages(conversation.id)).map(row => row.source),
      ["ui_action", "pending_action_resolution", "pending_action_resolution"]);
    assert.equal(await runNext(), false);

    stage = "legacy batch confirmation race, partial publication and missing receipt";
    const mixed = await newGroup();
    const countBefore = publishCount;
    const competing = await Promise.all([mixed.decide("confirm"), mixed.decide("discard")]);
    assert.deepEqual(competing.map(r => r.statusCode).sort(), [200, 409]);
    const approved = competing[0].statusCode === 200;
    assert.equal(await mixed.state(), approved ? "failed" : "rejected");
    assert.equal(publishCount, countBefore);
    // Simulate an earlier Core that reports a conflict-free file check. Two
    // separate contracts bound to HEAD must still stop before their first write.
    const bound = await newGroup();
    const competingApprovals = await Promise.all([bound.decide("confirm"), bound.decide("confirm")]);
    assert.deepEqual(competingApprovals.map(r => r.statusCode).sort(), [200, 409]);
    const stopped = competingApprovals.find(r => r.statusCode === 200)!.json();
    assert.equal(stopped.status, "failed");
    assert.equal(stopped.publication_outcome, "not_published");
    assert.deepEqual(stopped.summary, { total: 2, applied: 0, failed: 2, skipped: 0 });
    for (const result of stopped.results) assert.equal(result.error.code, "BATCH_REPREPARE_REQUIRED");
    assert.equal(publishCount, countBefore);

    // Prior releases could stop partway through a group. Seed each historical
    // outcome directly. Reading or repairing it cannot authorize its siblings.
    const { appendPendingActionBatchUserReceipts, userReceiptText } =
      await import("../src/services/pending-action-history.js");
    for (const sibling of ["applied", "failed", "applying"] as const) {
      head = randomBytes(20).toString("hex");
      const batch = await newGroup();
      await appendPendingActionBatchUserReceipts({
        actions: batch.group, actionKind: "confirm",
        textForAction: (_, index, count) => userReceiptText("confirm", index, count),
      });
      const appliedId: string = batch.group[0].id;
      for (const [i, action] of batch.group.entries()) {
        const state = i ? sibling : "applied";
        const receipt = state === "applied"
          ? { status: "published", commit_sha: randomBytes(20).toString("hex"), audit: "private audit" }
          : state === "failed" ? { status: "not_published" } : null;
        await db.query(`UPDATE pending_actions SET state=$2,claimed_by_user_id=$3,result_receipt=$4,
          reconciliation_required_at=CASE WHEN $2='applying' THEN NOW() END,
          resolved_at=CASE WHEN $2<>'applying' THEN NOW() END,receipt_pending=$2<>'applying'
          WHERE id=$1`, [action.id, state, userId, receipt]);
      }
      await restartWorker();
      assert.equal(await batch.state(), sibling === "applied" ? "published"
        : sibling === "failed" ? "partial" : "reconciliation_required");
      const { states } = await progress(conversation.id);
      assert.deepEqual(states, sibling === "applying"
        ? [{ workflow_id: batch.group[0].workflow_id, state: "reconciliation_required" }] : []);
      const beforeRepair: number = (await listConversationMessages(conversation.id)).length;
      const missing: { rowCount: number | null } = await db.query(`DELETE FROM conversation_messages WHERE conversation_id=$1
        AND source='pending_action_resolution' AND blocks->0->'pending_action'->>'id'=$2`, [conversation.id, appliedId]);
      assert.equal(missing.rowCount, 1);
      assert.equal((await batch.decide("confirm", batch.members.slice(1))).statusCode, 409);
      assert.equal((await listConversationMessages(conversation.id)).length, beforeRepair - 1);
      for (const verb of ["confirm", "discard", "request-changes"]) {
        assert.equal((await batch.decide(verb)).statusCode, 409);
      }
      assert.equal((await listConversationMessages(conversation.id)).length, beforeRepair);
      assert.equal(publishCount, countBefore);
      assert.equal(await runNext(), false);
    }
  }
  stage = "unconfirmed publication";
  publish = "uncertain";
  const lost = await prepare();
  assert.equal((await post(lost.id)).statusCode, 502);
  assert((await getPendingAction(lost.id))?.reconciliation_required_at);
  assert.deepEqual((await progress(lost.contextId)).states, [{ workflow_id: lost.workflow, state: "reconciliation_required" }]);
  assert.equal(await runNext(), false);
  if (standalone) {
    const retained = await db.query(`SELECT count(*) FROM conversation_messages
      WHERE content IS NOT NULL OR (source <> 'pending_action_resolution' AND blocks <> '[]'::jsonb)`);
    assert.equal(retained.rows[0].count, "0");
    await (await import("../src/services/pending-action-history.js")).recoverStandaloneChat();
    assert.equal(await runNext(), false);
  }
  successMessage = `[approval follow-up] ${standalone ? "standalone" : "hosted"} passed: ${publishCount} synthetic attempts, ${requests.length} agent calls and ${transportCalls} worker stream checks`;
} catch (error) {
  if (error instanceof Error) {
    const cause = error.cause as { code?: string } | undefined;
    const code = cause?.code && /^[0-9A-Z]{5}$/.test(cause.code) ? cause.code : undefined;
    console.error("Fixture failure location", code, error.stack?.match(/[\w-]+\.(?:ts|js):\d+:\d+/g)?.slice(0, 7));
  }
  const line = error instanceof Error ? error.stack?.match(/verify-approval-followups\.ts:(\d+)/)?.[1] : undefined;
  const numeric = error instanceof assert.AssertionError && typeof error.actual === "number" ? error.actual : "";
  throw new Error(`Approval follow-up check failed at ${stage} (${error instanceof Error ? error.name : "error"} ${line ?? ""} ${numeric})`);
} finally {
  globalThis.fetch = network;
  await testDatabase.close({
    app, closePool: close,
    removeFiles: () => rm(dir, { recursive: true, force: true }),
  });
}
if (!process.exitCode) console.log(successMessage);
