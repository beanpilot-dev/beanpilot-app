// Invoke only via run.sh with an empty working directory and a disposable DB.
import { execFileSync } from "node:child_process";
import { appendFile, readFile } from "node:fs/promises";
import { mock } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import Fastify from "fastify";
import { chromium } from "playwright";
import { leaveBeforeFirstId, firstMessage, navigateConversations, lateTitle, discardPreview, observeChat, reloadHistory } from "./journeys.mjs";

let phase = "configuration";
function check(ok, label) {
  if (!ok) {
    if (/^[a-z0-9-]+$/.test(label)) phase += "/" + label;
    throw new Error("Check failed");
  }
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
const remote = (...args) => git("--git-dir=remote.git", ...args);
const head = () => remote("rev-parse", "HEAD");

async function replay() {
  const { DATABASE_URL, AGENT_CORE_URL, APPLY_URL } = process.env;
  const withModels = process.env.BEANPILOT_PERSONAL_MODELS === "1";
  check(new URL(DATABASE_URL).hostname === "127.0.0.1" &&
    [AGENT_CORE_URL, APPLY_URL].every((url) => /^http:\/\/127\.0\.0\.1:\d+$/.test(url))
    && (withModels || AGENT_CORE_URL !== APPLY_URL), "fixture-urls");
  const initial = head();
  // The real routes, persistence, SSE and application services are under test.
  // Only GitHub credentials and the authenticated session are substituted.
  mock.module("../../dist/services/github.js", {
    namedExports: {
      acquireGitHubRepository: async (repositoryId, context) => {
        check(repositoryId === "fixture-repo" && context.workspaceId === "fixture", "workspace-binding");
        return { url: "https://github.com/fixture/ledger.git", token: "local-fixture" };
      },
      invalidateExecutionToken() {},
      checkInstallationHealth() { throw new Error("unexpected-github-probe"); },
      getMcpRepoToken({ workspaceId, installationId, repositoryId, publication }) {
        check(workspaceId === "fixture" && installationId === 11 && repositoryId === 12
          && (!publication || publication.purpose === "ledger"), "unexpected-mcp-token");
        return "local-fixture";
      },
    },
  });
  phase = "migration";
  const { migrateDatabase } = await import("../../dist/db/migrate.js");
  const { getPool, closePool } = await import("../../dist/db/pool.js");
  const { getDb } = await import("../../dist/db/drizzle.js");
  const { users, workspaces, workspaceMembers, githubIdentities, githubInstallations, githubRepositories,
    workspaceLedgerConfigs } = await import("../../dist/db/schema.js");
  await migrateDatabase();
  const { auth } = await import("../../dist/lib/auth.js");
  const { config } = await import("../../dist/config.js");
  const { defaultChatRequestApplicationDependencies: deps, ChatRequestApplicationService } = await import("../../dist/services/chat-request.js");
  const { ensureOnboardingWelcomeConversation } = await import("../../dist/services/onboarding-welcome.js");
  const { requireOwnerWorkspace } = await import("../../dist/db/workspaces.js");
  const app = Fastify({ logger: false });
  const user = { id: "test-owner", name: "Fixture", email: "fixture@example.invalid", emailVerified: true };
  const session = { user, session: { id: "fixture-session", userId: user.id, expiresAt: new Date(Date.now() + 3600000) } };
  const workspace = { id: "fixture", name: "Fixture", integrationStatus: "ready", managementEnabled: true };
  const barrier = Promise.withResolvers();
  const snapshotReached = Promise.withResolvers();
  const { createFollowupWorker } = await import("../../dist/services/approval-followups.js");
  const followups = createFollowupWorker(app.log);
  let browser;
  let relay;

  try {
    const db = getDb();
    await db.insert(users).values(user);
    await db.insert(workspaces).values(workspace);
    await db.insert(workspaceMembers).values({ id: "owner", role: "owner", userId: user.id, workspaceId: workspace.id });
    await db.insert(githubIdentities).values({ id: "actor", userId: user.id, githubUserId: 13, login: "fixture" });
    await db.insert(githubInstallations).values({
      authorizedGithubUserId: 13, permissions: { contents: "write" }, userPermission: "write",
      id: "installation", workspaceId: workspace.id, installationId: 11, githubAccountId: 13,
      lastCheckStatus: "healthy", lastCheckedAt: new Date(),
    });
    await db.insert(githubRepositories).values({
      id: "fixture-repo", workspaceId: workspace.id, installationId: "installation", repoId: 12,
      fullName: "fixture/ledger", owner: "fixture", defaultBranch: "main", enabledStatus: "enabled",
    });
    await db.insert(workspaceLedgerConfigs).values({
      workspaceId: workspace.id, repositoryId: "fixture-repo", setupStatus: "completed",
      validationStatus: "valid", validatedHeadSha: initial, beancountEntryPath: "data/main.beancount",
      sidecarMainPath: "data/agent_inc/main.beancount", sidecarWriteDir: "data/agent_inc",
    });
    auth.api.getSession = async () => session;
    const original = deps.dispatchChat;
    let dispatches = 0;
    const previewStats = { tools: 0, approvals: 0, snapshots: 0, failures: 0 };
    deps.dispatchChat = async function* (req, ctx, signal) {
      dispatches++;
      for await (const item of original(req, ctx, signal)) {
        if (req.query === "fixture-interrupted" && item.phase === "preflight") {
          throw new Error("fixture-interrupted");
        }
        if (req.query === "fixture-import-approve") {
          if (item.category === "tool" && item.state === "started") previewStats.tools++;
          if (item.type === "approval_required") previewStats.approvals++;
          if (item.type === "fatal") {
            previewStats.failures++;
            snapshotReached.resolve(false);
          }
          if (item.type === "history_snapshot") {
            previewStats.snapshots++;
            snapshotReached.resolve(true);
            await barrier.promise;
          }
        }
        yield item;
      }
    };
    phase = "server";
    if (withModels) {
      const { createRelay } = await import("../../dist/services/personal-relay.js");
      config.uploadDir = process.cwd() + "/uploads";
      relay = createRelay();
      await relay.listen({ path: process.cwd() + "/relay/models.sock" });
      await app.register((await import("@fastify/multipart")).default);
      for (const route of ["personal-model", "upload"]) {
        await app.register((await import(`../../dist/routes/${route}.js`)).default, { prefix: "/api" });
      }
    }
    for (const route of ["app", "model-selection", "chat", "conversations", "approvals"]) {
      await app.register((await import(`../../dist/routes/${route}.js`)).default, { prefix: "/api" });
    }
    await app.register((await import("../../dist/routes/pending-actions.js")).default, {
      prefix: "/api", wakeFollowups: followups.wake,
    });
    followups.start();
    app.get("/api/auth/get-session", async () => session);
    app.get("/api/github/status", async () => ({ workspace: { ...workspace, integration_status: "ready" } }));
    app.get("/api/workspace/activity", async () => ({ events: [] }));
    app.get("/api/mcp/ledger", async () => ({
      status: "unavailable", binding: null, request_id: "fixture",
      capabilities: { developer_token: false, oauth: false, tools: [], scopes: [] },
    }));
    app.get("/api/mcp/connections", async () => ({ connections: [], csrf_token: "" }));
    app.post("/api/cache/warm", async () => ({ status: "ok" }));
    const frontend = new URL("../../../frontend/dist/", import.meta.url);
    app.get("/assets/:name", async (request, reply) => {
      const { name } = request.params;
      if (!/^[a-z0-9_-]+\.(js|css|svg)$/i.test(name)) return reply.code(404).send();
      return reply.type(name.endsWith(".svg") ? "image/svg+xml" : name.endsWith(".css") ? "text/css" : "text/javascript")
        .send(await readFile(new URL(`assets/${name}`, frontend)));
    });
    for (const path of ["/", "/mcp", "/ledger-guide", "/models", "/playground", "/conversations/:id",
      "/approvals", "/approvals/chat/:id", "/approvals/mcp/:id", "/approve/:id"]) {
      app.get(path, async (_, reply) =>
        reply.type("text/html").send(await readFile(new URL("index.html", frontend))));
    }
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const api = (path, payload, timeout = 25000, headers = {}) => fetch(origin + "/api" + path, {
      method: payload ? "POST" : "GET",
      headers: { "content-type": "application/json", ...headers },
      body: payload && JSON.stringify(payload),
      signal: AbortSignal.timeout(timeout),
    });
    config.browserOrigins.add(origin);
    if (withModels) {
      if (process.env.CHAT_TEST_GUIDE_ONLY !== "1") {
        phase = "personal-models";
        const { modelJourneys } = await import("./models.mjs");
        browser = await chromium.launch();
        await modelJourneys(browser, origin, head, getPool(), config, api, value => { phase = value; });
      }
      phase = "hosted-guide";
      const { guideJourney, guideNavigation } = await import("./guide.mjs");
      await guideJourney(origin, api, remote, getPool(), value => { phase = value; });
      if (browser) await guideNavigation(browser, origin, api, value => { phase = value; });
      return;
    }
    const history = async (id) => (await api(`/conversations/${id}/history`)).json();
    const create = async () => (await (await api("/conversations", { name: "Fixture" })).json()).id;
    const csrfHeaders = { origin, cookie: "mcp_csrf=" + "a".repeat(32), "x-csrf-token": "a".repeat(32) };
    const resolve = (id, action = "confirm") =>
      api(`/pending-actions/${id}/${action}`, { idempotency_key: `fixture-${id}` }, 25000, csrfHeaders);
    async function waitFor(id, status) {
      for (let i = 0; i < 120; i++) {
        const result = await history(id);
        if (result.agent_runs[0]?.status === status) return result;
        await sleep(100);
      }
      throw new Error("run-timeout");
    }
    async function chat(prompt, status = "succeeded") {
      const id = await create();
      const response = await api("/chat", { context_id: id, message: prompt, client_request_id: prompt });
      check(response.ok && (await response.text()).trim().endsWith("data: [DONE]"), "stream-end");
      const snapshot = await waitFor(id, status);
      check(snapshot.last_client_request_id === prompt, "client-id");
      return snapshot;
    }
    function approval(snapshot) {
      const action = snapshot.active_pending_action;
      check(snapshot.pending_actions.length === 1 && action?.action_type === "change_set", "approval-contract");
      check(action.display_summary.review.impact.positions.total === 2, "native-impact");
      check(action.display_summary.review.operations.length === 1, "native-items");
      const diff = action.display_summary.diff;
      check(/Expenses:Demo\s+4 USD/.test(diff) && /Assets:Demo\s+-4 USD/.test(diff), "expected-postings");
      check(!Object.hasOwn(action, "opaque_payload") && !JSON.stringify(snapshot).includes("after_publication"),
        "private-payload");
      return action.id;
    }

    phase = "isolation";
    for (const agent of [AGENT_CORE_URL, APPLY_URL]) {
      const demo = await fetch(agent + "/demo/start?workspace_id=fixture", { method: "POST" });
      check(demo.status === 404, "demo-unavailable");
      const runtime = await fetch(agent + "/ledger/v1/execute", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          execution_id: "isolated", operation: "preflight", user_id: user.id, branch: "main",
          repo: { url: "local-fixture", token: "local-fixture" },
        }),
      });
      check(runtime.status === 401, "private-runtime-needs-service-auth");
    }
    phase = "cancellation";
    const cancelId = await create();
    const pending = await new ChatRequestApplicationService().handle({
      userId: user.id, contextId: cancelId, requestId: "cancel", clientRequestId: "cancel",
      message: "fixture-cancelled", logger: app.log, logContext: {},
    });
    check((await pending.events.next()).value.state === "starting", "start");
    await pending.events.return();
    const cancelled = await history(cancelId);
    check(dispatches === 0 && cancelled.agent_runs[0].status === "failed"
      && cancelled.agent_runs[0].failure_code === "SRV_STREAM_INTERRUPTED"
      && cancelled.messages.length === 1 && !cancelled.requires_user_input, "cancel-no-completion");

    phase = "onboarding";
    const welcome = await ensureOnboardingWelcomeConversation({
      logger: app.log, userId: user.id, workspace: await requireOwnerWorkspace(user.id),
      requestId: "onboarding", repositoryId: "fixture-repo", setupKind: "existing_ledger",
      bindingId: (await (await import("../../dist/db/hosted-ledger.js")).currentHostedLedger({ userId: user.id })).bindingId,
    });
    const onboarded = await waitFor(welcome.id, "succeeded");
    check(onboarded.messages.length === 1 && onboarded.pending_actions.length === 0, "welcome");
    phase = "browser";
    const id = await create();
    browser = await chromium.launch();
    const invalidZone = await api("/chat", { context_id: id, message: "test", time_zone: "invalid/calendar" });
    const refused = await invalidZone.json();
    check(invalidZone.status === 400 && refused.code === "invalid_time_zone"
      && refused.request_id && !JSON.stringify(refused).includes("invalid/calendar"), "invalid-time-zone");
    const page = await browser.newPage({ locale: "en-US", timezoneId: "Asia/Shanghai" });
    await observeChat(page);
    page.setDefaultTimeout(15000);
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    // Reproduce slow route resolution deterministically. A draft composer
    // here would send the message to an unrelated new conversation.
    const conversationUrl = origin + "/api/conversations/" + id;
    const historyUrl = conversationUrl + "/history?after=0";
    const releaseConversation = Promise.withResolvers();
    await page.route(conversationUrl, async (route) => {
      await releaseConversation.promise;
      await route.continue();
    });
    let initialLoad;
    try {
      // Handle both timeouts through the sanitized E2E failure reporter.
      await Promise.all([
        page.waitForRequest(conversationUrl),
        page.goto(`${origin}/conversations/${id}`),
      ]);
      check(await page.locator(".main-area [role=status]").isVisible(), "loading-conversation");
      check(await page.locator(".review-composer").count() === 0, "no-premature-composer");
      initialLoad = page.waitForResponse(historyUrl);
    } finally {
      releaseConversation.resolve();
    }
    check((await (await initialLoad).json()).conversation.id === id, "initial-history");
    const input = page.locator("textarea").first();
    await input.fill("fixture-import-approve");
    const pendingRequest = page.waitForRequest((r) => r.url() === origin + "/api/chat");
    await input.press("Enter");
    const chatRequest = await pendingRequest;
    const payload = chatRequest.postDataJSON();
    const chatResponse = await chatRequest.response();
    check(chatResponse?.ok(), "chat-http-" + chatResponse?.status());
    check(payload.time_zone === "Asia/Shanghai" && !("as_of" in payload), "browser-time-zone");
    check(payload.context_id === id && payload.client_request_id, "active-context");
    phase = "durable-preview";
    try {
      check(await Promise.race([snapshotReached.promise, sleep(15000, false, { ref: false })]), "snapshot");
    } catch (error) {
      const snapshot = await history(id);
      console.error("Preview diagnostics", {
        ...previewStats,
        pending: snapshot.pending_actions.length,
        runs: snapshot.agent_runs.length,
        failed: snapshot.agent_runs[0]?.status === "failed",
        requestMatched: payload.context_id === id,
      });
      throw error;
    }
    const first = await history(id);
    const run = first.agent_runs[0];
    check(run.status === "running" && run.client_request_id === payload.client_request_id, "active-run");
    check(head() === initial && first.messages.length === 1, "no-write-before-review");
    check(previewStats.approvals === 1 && !first.pending_actions.length && !first.requires_user_input
      && !await page.locator(".review-composer__commit").count(), "no-partial-review");
    barrier.resolve();
    const later = await waitFor(id, "succeeded");
    const action = approval(later);
    await page.locator(".review-composer__commit").waitFor();
    phase = "reload";
    const restored = await reloadHistory(page, origin, id);
    check(approval(restored) === action && restored.agent_runs[0].status === "succeeded", "reload-pending");
    await page.locator(".review-composer__commit").waitFor();
    check(later.last_client_request_id === payload.client_request_id && later.messages.length === 2, "recovery");
    check(later.agent_runs.length === 1 && later.agent_runs[0].activities.length > 0 &&
      later.agent_runs[0].activities.every((e) => e.run_id === run.id), "activities");
    const duplicate = await api("/chat", payload, 25000, csrfHeaders);
    const replay = await duplicate.text();
    check(payload.history_mode === "incremental" && !replay.includes("history_snapshot") &&
      replay.includes(run.id) && dispatches === 1, "replay-no-new-agent");

    phase = "concurrent-confirm";
    config.agentCoreUrl = APPLY_URL;
    const confirmUrl = origin + "/api/pending-actions/" + action + "/confirm";
    const reviewBadge = page.locator('.sidebar [aria-current="page"] .sidebar__item__badge');
    await reviewBadge.waitFor();
    const firstConfirmation = page.waitForResponse(confirmUrl);
    await page.locator(".review-composer__commit").click();
    const [browserResult, concurrent] = await Promise.all([firstConfirmation, resolve(action)]);
    const statuses = [browserResult.status(), concurrent.status];
    check(statuses.includes(200) && statuses.every((s) => [200, 409].includes(s)), "claim");
    check((await resolve(action)).ok, "repeated-confirm");
    const ordinary = await history(id);
    check(!ordinary.requires_user_input && ordinary.agent_runs.length === 1
      && ordinary.structured_messages.map(row => row.source).join() === "user,agent,ui_action,pending_action_resolution",
      "resolved-without-new-run");
    if (browserResult.ok()) await reviewBadge.waitFor({ state: "detached" });
    const published = head();
    check(remote("rev-list", "--count", initial + "..HEAD") === "1", "publish-count");
    const changed = remote("diff", "--name-only", initial, published).split("\n");
    check(changed.every((name) => name.startsWith("data/agent_inc/")), "write-scope");
    const patch = remote("diff", initial, published);
    check(/Expenses:Demo\s+4 USD/.test(patch) && /Assets:Demo\s+-4 USD/.test(patch), "published-postings");

    config.agentCoreUrl = AGENT_CORE_URL;
    // Start subsequent documents without cached transcripts. Reload must recover
    // what the server saved, even if the UI already showed an optimistic result.
    await page.addInitScript(() => localStorage.clear());
    phase = "first-message";
    const beforeDraft = dispatches;
    const createdId = await firstMessage(page, origin, api);
    phase = "conversation-navigation";
    await navigateConversations(page, origin, createdId);
    check(dispatches === beforeDraft + 1 && head() === published, "navigation-no-side-effects");

    phase = "late-title";
    // Keep the real title dispatch and persistence, but let the browser
    // finish the first turn before the title can be saved.
    const titleGate = Promise.withResolvers();
    const generateTitle = deps.generateTitle;
    deps.generateTitle = async (input) => {
      await titleGate.promise;
      return generateTitle(input);
    };
    try {
      await lateTitle(page, origin, titleGate.resolve);
      check(dispatches === beforeDraft + 2 && head() === published, "title-no-side-effects");
    } finally {
      titleGate.resolve();
      deps.generateTitle = generateTitle;
    }

    phase = "background-first-message";
    await leaveBeforeFirstId(page, origin, api);
    check(dispatches === beforeDraft + 3 && head() === published, "background-no-side-effects");

    phase = "discard";
    const preview = await chat("fixture-import-discard");
    const discard = approval(preview);
    await discardPreview(page, origin, preview.conversation.id, discard);
    // A late confirmation from another tab cannot reverse the user's decision.
    const late = await resolve(discard);
    check(late.status === 409 && (await late.json()).error.code === "PENDING_ACTION_CONFLICT"
      && head() === published, "discard-not-claimable");
    phase = "expired";
    const expired = approval(await chat("fixture-import-expired"));
    await getPool().query("UPDATE pending_actions SET expires_at=now() - interval '1 second' WHERE id=$1", [expired]);
    check(!(await resolve(expired)).ok, "expired");
    phase = "invalid";
    for (const [prompt, status] of [
      ["fixture-import-invalid", "succeeded"], ["fixture-markdown", "succeeded"],
      ["fixture-model-failure", "failed"], ["fixture-interrupted", "failed"],
    ]) {
      phase = prompt;
      check(!(await chat(prompt, status)).pending_actions.length, "no-invalid-review");
    }
    check(head() === published, "no-other-publish");

    if (process.env.CHAT_TEST_PROVIDER_STALL === "1") {
      phase = "stalled-followup";
      const context_id = await create();
      const body = { context_id, message: "fixture-stalled-followup", client_request_id: "stalled", history_mode: "incremental" };
      const before = dispatches;
      const started = performance.now();
      const stream = await (await api("/chat", body, 48000)).text();
      const elapsed = performance.now() - started;
      const failed = await waitFor(context_id, "failed");
      check(elapsed >= 33000 && elapsed < 48000 && stream.includes('"type":"fatal"')
        && stream.includes(": keep-alive\n\n") && stream.includes('"code":"MODEL_TIMEOUT"')
        && stream.includes("data: [DONE]") && !stream.includes("history_snapshot")
        && failed.agent_runs[0].failure_code === "MODEL_TIMEOUT"
        && failed.agent_runs[0].failure_message === "Model response timed out. Please retry."
        && JSON.stringify(failed.messages).includes("Model response timed out. Please retry.")
        && !failed.pending_actions.length && !failed.requires_user_input, "stalled-turn-failed");
      const replay = await (await api("/chat", body)).text();
      check(replay.includes(failed.agent_runs[0].id) && dispatches === before + 1
        && head() === published, "stalled-turn-idempotent");
      console.log("Stalled follow-up safely failed in", Math.round(elapsed), "ms");
    }

    if (process.env.CHAT_TEST_PROVIDER_HEARTBEAT === "1") {
      phase = "heartbeat-followup";
      const context_id = await create();
      const body = { context_id, message: "fixture-heartbeat", client_request_id: "heartbeat" };
      const started = performance.now();
      const stream = await (await api("/chat", body, 155000)).text();
      const elapsed = performance.now() - started;
      const result = await waitFor(context_id, "succeeded");
      check(elapsed >= 120000 && stream.includes(": keep-alive\n\n")
        && stream.includes("data: [DONE]") && !stream.includes('"type":"fatal"')
        && !result.pending_actions.length && result.messages.length === 2
        && !JSON.stringify(result.messages).includes("keep-alive") && head() === published,
        "heartbeat-turn-complete");
      console.log("Heartbeating follow-up completed in", Math.round(elapsed), "ms");
    }

    phase = "stale";
    const stale = approval(await chat("fixture-import-stale"));
    const target = changed.find((name) => name !== "data/agent_inc/main.beancount");
    check(target && /^data\/agent_inc\/[a-z0-9_.-]+$/i.test(target), "fixture-sidecar");
    git("clone", "--quiet", "remote.git", "drift");
    await appendFile(`drift/${target}`, "\n; external change\n");
    git("-C", "drift", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "commit", "-qam", "drift");
    git("-C", "drift", "push", "--quiet");
    const drift = head();
    check((await resolve(stale)).status === 409 && head() === drift, "stale-action");
    if (process.env.CHAT_TEST_FOLLOWUPS === "1") {
      phase = "prepare-followup";
      const contextId = await create();
      await page.goto(`${origin}/conversations/${contextId}`);
      let sends = 0;
      page.on("request", r => { if (r.url() === origin + "/api/chat") sends++; });
      await input.fill("fixture-import-followup");
      const [sent] = await Promise.all([
        page.waitForRequest(origin + "/api/chat"),
        input.press("Enter"),
      ]);
      check(sent.postDataJSON().model_choice?.id, "pinned-recipient");
      await page.locator(".review-composer__commit").waitFor();
      const before = await waitFor(contextId, "succeeded");
      const actionId = approval(before);
      const prose = "I prepared the entry and will verify the posted total after approval.";
      check(before.structured_messages[1].content === prose && head() === drift, "answer-before-approval");
      await page.getByText(prose, { exact: true }).first().waitFor();
      phase = "inbox-followup";
      await page.goto(origin + "/approvals");
      const list = await (await api("/approvals?section=pending&source=chat")).json();
      const item = list.items.find(row => row.conversation_id === contextId);
      check(item?.state === "active", "inbox-item");
      await page.locator(`.approval-row[href="/approvals/chat/${item.id}"]`).click();
      const [published] = await Promise.all([
        page.waitForResponse(`${origin}/api/pending-actions/${actionId}/confirm`),
        page.locator(".mcp-review__actions .workspace-button--primary").click(),
      ]);
      check(published.ok() && (await resolve(actionId)).ok, "followup-published");
      phase = "posted-query";
      await page.goto(`${origin}/conversations/${contextId}`);
      const answer = "Published total verified: 8 USD.";
      await page.getByText(answer, { exact: true }).first().waitFor();
      const after = await history(contextId);
      check(after.agent_runs.length === 2 && after.agent_runs[0].triggering_action_id === actionId
        && after.agent_runs.every(run => run.status === "succeeded")
        && after.structured_messages.map(row => row.source).join() === "user,agent,ui_action,pending_action_resolution,agent"
        && after.structured_messages[4].content === answer, "single-followup");
      check(sends === 1 && remote("rev-list", "--count", drift + "..HEAD") === "1", "no-chat-replay");
      console.log("Published BQL follow-up passed. One user send and one server continuation.");
    }
    console.log("Chat E2E passed. One publication per confirmation, no unauthorized changes.");
  } finally {
    barrier.resolve();
    await browser?.close();
    await relay?.close();
    await app.close();
    await followups.stop();
    await closePool();
  }
}

replay().catch((error) => {
  // Do not print browser diagnostics, ledger information, credentials or Git output.
  const location = error.stack?.match(/(?:replay|journeys|models|guide)\.mjs:\d+/)?.[0] ?? "?";
  console.error(`Chat E2E failed in ${phase} at ${location} (${error.name})`);
  process.exitCode = 1;
});
