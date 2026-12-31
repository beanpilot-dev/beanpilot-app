/** Called only inside the disposable GitHub health fixture with stubbed auth and GitHub. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import { approvalInput } from "./approval-fixture.js";
import { currentHostedLedger } from "../src/db/hosted-ledger.js";
import { config } from "../src/config.js";
import { listRecentRuns } from "../src/db/agent-runs.js";
import { appendConversationMessage, textBlock } from "../src/db/conversation-messages.js";
import { createConversationForWorkspace, getConversation } from "../src/db/conversations.js";
import { getEnabledRepositoryForWorkspace, getGitHubWorkspaceSnapshot, resetGitHubBindingForWorkspace } from "../src/db/github.js";
import { getDb } from "../src/db/drizzle.js";
import { beginLedgerSetup, completeSetup } from "../src/db/onboarding.js";
import { getPool } from "../src/db/pool.js";
import { createPendingAction, createWorkflow, getPendingAction } from "../src/db/workflows.js";
import { requireOwnerWorkspace } from "../src/db/workspaces.js";
import chatRoutes from "../src/routes/chat.js";
import accountRoutes from "../src/routes/accounts.js";
import conversationRoutes from "../src/routes/conversations.js";
import pendingActionRoutes from "../src/routes/pending-actions.js";
import type { ChatRequest } from "../src/services/agent.js";
import { ChatRequestApplicationService } from "../src/services/chat-request.js";
import { resolveHostedMcpTarget } from "../src/services/mcp-connections.js";
import { GuideUnavailable, prepareOwnerGuide } from "../src/services/ledger-guide.js";
import { ensureOnboardingWelcomeConversation } from "../src/services/onboarding-welcome.js";
import { resolveWorkspaceStorage } from "../src/services/workspace-storage.js";

export async function verifyHostedConversations(
  { userId, workspaceId, repositoryRowId }: { userId: string; workspaceId: string; repositoryRowId: string },
  switchFixtureRepository: (id: number) => void,
) {
  const app = Fastify({ logger: false });
  await app.register(conversationRoutes);
  await app.register(accountRoutes);
  await app.register(chatRoutes);
  await app.register(pendingActionRoutes);
  const github = globalThis.fetch;
  const dispatches: ChatRequest[] = [];
  const statsBranches: string[] = [];
  let coreCalls = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (!url.startsWith(config.agentCoreUrl + "/")) return github(input, init);
    coreCalls++;
    if (url.endsWith("/capabilities")) return Response.json({ version: 1, standalone: false, builtin_domain: "example.test" });
    if (url.endsWith("/conversation-title")) return Response.json({ status: "ok", title: "Fixture" });
    if (url.endsWith("/stats")) {
      statsBranches.push(JSON.parse(String(init?.body)).repo.branch);
      return Response.json({ status: "ok", rows: [] });
    }
    if (url.endsWith("/accounts")) {
      await setBranch("books/current");
      return Response.json({ status: "ok", accounts: ["old-account"], raw_accounts: ["old-raw"] });
    }
    if (url.endsWith("/actions/apply")) {
      await setBranch("books/current");
      return Response.json({ status: "error" }, { status: 502 });
    }
    assert.ok(url.endsWith("/agent/chat"));
    const body = JSON.parse(String(init?.body)) as ChatRequest;
    dispatches.push(body);
    const snapshot = { type: "history_snapshot", run_id: body.agent_run_id,
      messages: [...body.messages, { role: "user", content: body.query }, { role: "assistant", content: "ok" }] };
    const chunks = body.query === "stream pause"
      ? [{ content: "first" }, { content: "old-stream" }, snapshot] : [snapshot];
    return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  };
  const db = getPool();
  const csrf = randomUUID();
  const post = (url: string, payload: object = {}) => app.inject({ method: "POST", url, payload,
    headers: { origin: config.frontendUrl, cookie: "mcp_csrf=" + csrf, "x-csrf-token": csrf } });
  const get = (url: string) => app.inject({ method: "GET", url });
  const welcome = async (repositoryId: string) => {
    const conversation = await ensureOnboardingWelcomeConversation({
      logger: app.log, userId, workspace: await requireOwnerWorkspace(userId),
      requestId: randomUUID(), setupKind: "existing_ledger", repositoryId,
      bindingId: (await (await import("../src/db/hosted-ledger.js")).currentHostedLedger({ userId, workspaceId }))!.bindingId,
    });
    assert.ok(conversation);
    for (let i = 0; i < 100; i++) {
      const [run] = await listRecentRuns(conversation.id);
      if (run?.status === "succeeded") return conversation.id;
      assert.notEqual(run?.status, "failed");
      await delay(20);
    }
    throw new Error("Welcome run did not finish");
  };
  const setBranch = async (branch: string | null) => {
    await db.query("UPDATE github_repositories SET default_branch=$2 WHERE id=$1", [repositoryRowId, branch]);
  };
  const linked = await getEnabledRepositoryForWorkspace(workspaceId);
  assert.ok(linked);
  const rebind = async (repoId: number) => {
    const snapshot = await getGitHubWorkspaceSnapshot(workspaceId, userId);
    assert.ok(snapshot?.accessId);
    assert.ok(await resetGitHubBindingForWorkspace(workspaceId, userId, snapshot.accessId));
    assert.deepEqual((await get("/conversations")).json(), []);
    assert.equal((await post("/conversations", { name: "unbound" })).statusCode, 409);
    switchFixtureRepository(repoId);
    // This fixture deliberately shares synthetic repository IDs with other
    // tests. The production binding check is exercised in verify-github-reconnect.
    const { rows: [repo] } = await db.query<{ id: string }>(`INSERT INTO github_repositories
      (id,workspace_id,installation_id,repo_id,full_name,owner,default_branch,private,enabled_status)
      VALUES ($1,$2,$3,$4,$5,'fixture','main',true,'enabled')
      ON CONFLICT (workspace_id,repo_id) DO UPDATE SET enabled_status='enabled',
        default_branch='main', full_name=excluded.full_name RETURNING id`,
    [randomUUID(), workspaceId, linked.installation.id, repoId, `fixture/repo-${repoId}`]);
    const target = { workspaceId, repositoryId: repo.id };
    const attempt = await getDb().transaction(tx => beginLedgerSetup(tx, target));
    await db.query("UPDATE workspaces SET integration_status='setting_up' WHERE id=$1", [workspaceId]);
    await db.query("UPDATE github_installations SET last_check_status='healthy',last_checked_at=now(),status='active',user_permission='write' WHERE id=$1", [linked.installation.id]);
    const version = (await db.query("SELECT management_version FROM workspaces WHERE id=$1", [workspaceId])).rows[0].management_version;
    assert.ok(await completeSetup({ ...target, userId, version, attemptId: attempt.id, entryPath: "main.bean",
      operation: "select_entry", validatedHeadSha: "b".repeat(40) }));
    await db.query("UPDATE workspaces SET integration_status='ready' WHERE id=$1", [workspaceId]);
    return repo.id;
  };
  try {
    const legacy = randomUUID();
    await db.query("INSERT INTO conversations (id,user_id,workspace_id,name,tag) VALUES ($1,$2,$3,'legacy','old-tag')",
      [legacy, userId, workspaceId]);
    await appendConversationMessage({ conversationId: legacy, role: "assistant",
      blocks: [textBlock("old-legacy")], content: "old-legacy" });
    assert.deepEqual((await get("/conversations")).json(), []);
    assert.equal((await get(`/conversations/${legacy}/history`)).statusCode, 404);
    assert.equal((await post("/chat", { context_id: legacy, message: "no" })).statusCode, 404);
    assert.equal(coreCalls, 0);

    const created = await post("/conversations", { name: "old-name", tag: "old-tag", account_whitelist: ["old-scope"] });
    assert.equal(created.statusCode, 201);
    assert.ok(!created.body.includes("binding"));
    const id = created.json().id;
    const outsider = randomUUID();
    assert.equal(await createConversationForWorkspace({ workspaceId, userId: outsider, name: "invalid" }), null);
    assert.equal(await resolveWorkspaceStorage(await requireOwnerWorkspace(userId),
      { userId: outsider, conversationId: id }), null);
    const chat = { context_id: id, message: "old-body", client_request_id: randomUUID() };
    assert.equal((await post("/chat", chat)).statusCode, 200);
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0].repo.branch, "main");
    assert.equal(dispatches[0].repo.github_repository_id, String(linked.repository.repo_id));
    assert.equal(dispatches[0].conversation.tag, "old-tag");
    assert.deepEqual(dispatches[0].conversation.account_whitelist, ["old-scope"]);
    await db.query("UPDATE workspace_ledger_configs SET validated_head_sha=repeat('b',40),updated_at=NOW() WHERE workspace_id=$1", [workspaceId]);
    assert.equal((await post("/chat", chat)).statusCode, 200);
    assert.equal(dispatches.length, 1, "idempotent replay stays on the same ledger");
    assert.equal((await post("/chat", { context_id: id, message: "follow up" })).statusCode, 200);
    assert.match(JSON.stringify(dispatches.at(-1)?.messages), /old-body/);

    const firstWelcome = await welcome(repositoryRowId);
    assert.equal(await welcome(repositoryRowId), firstWelcome);
    assert.equal((await listRecentRuns(firstWelcome)).length, 1);
    const workspace = await requireOwnerWorkspace(userId);
    const storage = await resolveWorkspaceStorage(workspace, { userId, conversationId: id });
    assert.ok(storage);
    const service = new ChatRequestApplicationService();
    const switched = await get("/accounts");
    assert.equal(switched.statusCode, 409);
    assert.deepEqual(switched.json().accounts, []);
    assert.deepEqual(switched.json().raw_accounts, []);
    assert.doesNotMatch(switched.body, /old-account|old-raw/);
    await setBranch("main");
    const live = async (message: string) => {
      const request = await service.handle({ userId, requestId: randomUUID(), logger: app.log,
        logContext: {}, contextId: id, message });
      assert.equal(request.kind, "stream");
      return request.events;
    };
    const buffered = await live("deliver history");
    for (;;) {
      const event = await buffered.next();
      assert.equal(event.done, false);
      if (event.value.type === "run_status") break;
    }
    const previous = await resolveHostedMcpTarget(userId, { workspaceId, repositoryId: repositoryRowId });
    assert.ok(previous);
    await setBranch("books/current");
    assert.equal((await buffered.next()).done, true, "withhold already assembled history after a switch");
    const beforeDraft = coreCalls;
    const runtimeSecret = config.ledgerRuntimeSecret;
    try {
      Object.assign(config, { ledgerRuntimeSecret: randomUUID() });
      const head = previous.ledger.validated_head_sha!;
      await assert.rejects(prepareOwnerGuide(userId, randomUUID(), {
        workspaceId, repositoryId: repositoryRowId, branch: previous.defaultBranch,
        configRevision: previous.revision, head_sha: head,
      }, { action: "add", after: "old-draft", expected_head_sha: head }), GuideUnavailable);
      assert.equal(coreCalls, beforeDraft, "do not prepare the old draft on another branch at the same HEAD");
    } finally {
      Object.assign(config, { ledgerRuntimeSecret: runtimeSecret });
    }
    await setBranch("main");
    assert.equal((await listRecentRuns(id))[0].status, "succeeded", "delivery cannot reverse settlement");
    const active = await live("stream pause");
    assert.equal((await active.next()).value?.type, "processing_state");
    assert.equal((await active.next()).value?.content, "first");
    await setBranch("books/current");
    const stopped = await active.next();
    assert.equal(stopped.value?.code, "REPO_AUTH_FAILED");
    assert.doesNotMatch(JSON.stringify(stopped.value), /old-stream|old-body|old-scope/);
    assert.equal((await active.next()).done, true);
    await setBranch("main");
    assert.equal((await listRecentRuns(id))[0].status, "failed");
    const recover = () => service.handle({ userId, requestId: randomUUID(), logger: app.log,
      logContext: {}, contextId: id, message: chat.message, clientRequestId: chat.client_request_id });
    const delayed = await recover();
    const paused = await recover();
    assert.equal(delayed.kind, "stream");
    assert.equal(paused.kind, "stream");
    assert.equal((await paused.events.next()).value?.type, "run_status");
    const prepared = await service.handle({ userId, requestId: randomUUID(), logger: app.log,
      logContext: {}, contextId: id, message: "delayed" });
    assert.equal(prepared.kind, "stream");
    const callsBeforeSwitch = coreCalls;
    await prepared.events.next();
    await setBranch("books/current");
    assert.equal((await delayed.events.next()).done, true);
    assert.equal((await paused.events.next()).done, true);
    const events = [];
    for await (const event of prepared.events) events.push(event);
    assert.ok(events.some(e => e.type === "fatal" && e.code === "REPO_AUTH_FAILED"));
    assert.doesNotMatch(JSON.stringify(events), /old-body|old-scope|old-tag/);
    assert.equal(coreCalls, callsBeforeSwitch, "rebind before lazy dispatch stops the request");
    assert.equal(await storage.acquireRepository(), null);
    assert.equal(await getConversation(id), null);
    assert.equal((await post("/chat", chat)).statusCode, 404);
    const other = (await post("/conversations", { name: "branch", tag: "new-tag" })).json();
    assert.equal((await get(`/conversations/${other.id}/stats`)).statusCode, 200);
    assert.deepEqual(statsBranches, ["books/current"]);
    assert.equal((await post("/chat", { context_id: other.id, message: "other branch" })).statusCode, 200);
    assert.equal(dispatches.at(-1)?.repo.branch, "books/current");
    assert.deepEqual(dispatches.at(-1)?.messages, []);
    for (const invalid of [null, "", "refs/heads/main", "../main", "main.lock"]) {
      await setBranch(invalid);
      assert.equal(await resolveHostedMcpTarget(userId, { workspaceId, repositoryId: repositoryRowId }), null);
      assert.equal((await post("/conversations", { name: "no branch" })).statusCode, 409);
      assert.deepEqual((await get("/conversations")).json(), []);
    }
    await setBranch("main");
    assert.equal(await getConversation(other.id), null);
    for (const column of ["beancount_entry_path", "sidecar_main_path", "sidecar_write_dir"]) {
      await db.query(`UPDATE workspace_ledger_configs SET ${column}='new/'||${column} WHERE workspace_id=$1`, [workspaceId]);
      assert.equal(Boolean(await getConversation(id)), column !== "beancount_entry_path");
      await db.query(`UPDATE workspace_ledger_configs SET ${column}=substr(${column},5) WHERE workspace_id=$1`, [workspaceId]);
      assert.ok(await getConversation(id));
    }

    const workflow = await createWorkflow({ conversationId: id, workspaceId, protocolMode: "pending_action" });
    const { action } = await createPendingAction({ conversationId: id, workspaceId, workflowId: workflow.id,
      actionType: "verify_action", schemaVersion: "1", idempotencyKey: randomUUID(),
      opaquePayload: { operation: "fixture" }, integrityDigest: "a".repeat(64),
      expiresAt: new Date(Date.now() + 60_000), displaySummary: { summary: "old-summary" } });

    // Same owner, identical branch, layout and HEAD, different numeric repository ID.
    const second = await rebind(linked.repository.repo_id + 1);
    assert.deepEqual((await get("/conversations")).json(), []);
    const before = coreCalls;
    const rejected = [
      await get(`/conversations/${id}`), await get(`/conversations/${id}/history?after=0`),
      await get(`/conversations/${id}/stats`), await post("/chat", chat),
      await post("/chat", { context_id: id, message: "no" }),
    ];
    for (const verb of ["confirm", "discard", "request-changes"]) {
      rejected.push(await post(`/pending-actions/${action.id}/${verb}`));
      rejected.push(await post(`/workflows/${workflow.id}/${verb}-all`));
    }
    for (const response of rejected) {
      assert.equal(response.statusCode, 404);
      const failure = response.json();
      assert.ok(response.headers["x-request-id"]);
      assert.equal(failure.request_id ?? failure.error?.request_id, response.headers["x-request-id"]);
      assert.doesNotMatch(response.body, /old-(?:body|tag|scope|summary)/);
    }
    assert.equal((await getPendingAction(action.id))?.state, "active");
    assert.equal(coreCalls, before);
    const secondWelcome = await welcome(second);
    assert.notEqual(firstWelcome, secondWelcome);
    assert.deepEqual((await get("/conversations")).json().map((c: { id: string }) => c.id), [secondWelcome]);
    const fresh = await post("/chat", { message: "new" });
    assert.equal(fresh.statusCode, 200);
    const body = dispatches.at(-1)!;
    assert.equal(body.query, "new");
    assert.ok(body.repo.url.endsWith(`/repo-${linked.repository.repo_id + 1}.git`));
    assert.equal(body.repo.github_repository_id, String(linked.repository.repo_id + 1));
    assert.deepEqual(body.messages, []);
    assert.equal(body.conversation.tag, null);
    assert.equal(body.conversation.account_whitelist, null);
    assert.doesNotMatch(fresh.body, /old-(?:body|tag|scope|summary)/);

    assert.equal(await rebind(linked.repository.repo_id), repositoryRowId);
    assert.equal(await welcome(repositoryRowId), firstWelcome);
    assert.equal(await getConversation(body.conversation.id!), null);
    const original = await get(`/conversations/${id}/history`);
    assert.equal(original.statusCode, 200);
    assert.match(original.body, /old-body/);
    assert.equal(original.json().active_pending_action, null, "unbound preview is not actionable after reconnect");
    assert.equal((await post(`/pending-actions/${action.id}/discard`)).statusCode, 409);
    assert.equal((await getPendingAction(action.id))?.state, "active");
    // A pre-upgrade approval has no grant. It cannot reach the runtime, even after re-enabling.
    // Simulate a separate management installation after read-only entry selection.
    await db.query("UPDATE workspace_ledger_configs SET sidecar_main_path='data/agent_inc/main.bean', sidecar_write_dir='data/agent_inc' WHERE workspace_id=$1", [workspaceId]);
    await db.query("UPDATE workspaces SET management_enabled=TRUE WHERE id=$1", [workspaceId]);
    const staleFlow = await createWorkflow({ conversationId: id, workspaceId, protocolMode: "pending_action" });
    const { action: stale } = await createPendingAction({ conversationId: id, workspaceId, workflowId: staleFlow.id,
      actionType: "verify_action", schemaVersion: "1", idempotencyKey: randomUUID(),
      opaquePayload: { operation: "fixture" }, integrityDigest: "b".repeat(64),
      expiresAt: new Date(Date.now() + 60_000), displaySummary: { summary: "old-preview" } });
    const beforeStale = coreCalls;
    assert.equal((await post(`/pending-actions/${stale.id}/confirm`)).statusCode, 409);
    assert.equal(beforeStale, coreCalls);
    assert.equal((await post(`/pending-actions/${stale.id}/discard`)).statusCode, 409);
    const ledger = await currentHostedLedger({ userId, workspaceId });
    assert.ok(ledger?.ledger.management_id);
    const target = { owner: userId, branch: ledger.branch, managementId: ledger.ledger.management_id,
      hosted: { url: "https://github.com/" + ledger.repository + ".git", ledger: ledger.ledger } };
    const prepare = async () => {
      const flow = await createWorkflow({ conversationId: id, workspaceId, protocolMode: "pending_action" });
      return (await createPendingAction({ conversationId: id, workspaceId, workflowId: flow.id,
        ...await approvalInput(target) })).action;
    };
    const current = await prepare();
    assert.equal((await get(`/conversations/${id}/history`)).json().active_pending_action.id, current.id);
    assert.equal((await post(`/pending-actions/${current.id}/discard`)).statusCode, 200);
    assert.equal((await getPendingAction(current.id))?.state, "discarded");
    const applying = await prepare();
    const ambiguous = await post(`/pending-actions/${applying.id}/confirm`);
    assert.equal(ambiguous.statusCode, 404);
    assert.doesNotMatch(ambiguous.body, /old-preview|old-body|old-scope/);
    assert.equal(await getConversation(id), null);
    await setBranch("main");
    assert.ok(await getConversation(id));
    assert.equal(await getConversation(legacy), null);
    console.log("Hosted conversation isolation passed for unknown provenance, HEAD changes, rebind, branch, layout, late dispatch, welcome and approvals.");
  } finally {
    globalThis.fetch = github;
    await app.close();
  }
}
