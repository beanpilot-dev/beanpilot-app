// Real hosted routes and Core, with the loopback model and disposable Git origin.
import { ok } from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Keep the real owner document. Control the order of the independent grant,
// MCP discovery and document responses, including failure during the first read.
export async function guideNavigation(browser, origin, api, phase) {
  phase("hosted-guide-page");
  const document = await (await api("/models/guide/document")).json();
  ok(document.state === "available" && document.editable && document.binding);
  const page = await browser.newPage({ locale: "zh-CN" });
  page.setDefaultTimeout(9000);
  const repository = { id: "fixture-repo", full_name: "fixture/ledger", default_branch: "main" };
  const entry_path = "data/main.beancount";
  let clients = 0;
  let mode = "offline";
  page.on("request", req => { if (req.url() === origin + "/api/mcp/connections") clients++; });
  await page.route("**/*", route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort());
  await page.route("**/api/github/status*", route => route.fulfill({ json: {
    workspace: { id: "fixture", name: "Fixture", integration_status: "ready" }, repository,
    github_check: { status: "healthy" }, ledger_snapshot: { setup_status: "completed", entry_path },
  } }));
  await page.route("**/api/workspace/ledger/access", route => route.fulfill({ json: {
    kind: "github", repository: repository.full_name, entry_path, branch: "main", management_enabled: true,
    guide_binding: document.binding, validation: mode === "balance" ? "BALANCE_ERRORS" : "CLEAN",
  } }));
  const reading = page.waitForRequest("**/api/models/guide/document");
  let discovery;
  await page.route("**/api/mcp/ledger", async route => {
    if (mode === "offline") {
      await reading;
      return route.fulfill({ status: 503, json: {} });
    }
    if (mode === "disabled") return route.fulfill({ status: 404, json: {} });
    return route.fulfill({ json: {
      status: "ready", request_id: "fixture", binding: { source_id: repository.id, branch: "main", config_version: "v1" },
      capabilities: { oauth: true, developer_token: false, tools: ["prepare_guide_change"],
        scopes: mode === "read" ? ["ledger:read"] : ["ledger:read", "ledger:propose"] },
    } });
  });
  await page.route("**/api/models/guide/document", async route => {
    // Let React observe discovery before releasing the document. This also
    // prevents negative help assertions passing while MCP is still loading.
    await (await discovery).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    return route.fulfill({ json: { ...document, editable: mode !== "locked" } });
  });
  try {
    for (mode of ["offline", "disabled", "normal", "balance", "locked", "read"]) {
      phase("hosted-guide-page-" + mode);
      discovery = page.waitForResponse(origin + "/api/mcp/ledger");
      await page.goto(origin + (mode === "offline" ? "/mcp#ledger-guide" : "/ledger-guide"));
      await page.waitForURL(origin + "/ledger-guide");
      await page.locator(".ledger-memory__scope").waitFor();
      const help = page.locator(".guide-help");
      if (mode === "normal") await help.waitFor();
      ok((await help.count()) === Number(mode === "normal") && clients === 0);
    }
    console.log("Hosted guide navigation E2E passed. Optional discovery and read-only access.");
  } finally { await page.close(); }
}

export async function guideJourney(origin, api, remote, pool, phase) {
  const fixture = JSON.parse(await readFile("relay/guide-drafts.json", "utf8"));
  const { before, after } = fixture.core_event.change;
  const target = "data/agent_inc/LEDGER.md";
  const head = () => remote("rev-parse", "HEAD");
  const start = head();
  const priorCalls = await readFile("relay/builtin", "utf8");
  const initial = remote("show", start + ":" + target);
  const conversation = await (await api("/conversations", { name: "Guide fixture" })).json();
  ok(conversation.id && initial.includes(before));
  const panelResponse = await api("/models/guide?conversation_id=" + conversation.id);
  const panel = await panelResponse.json();
  ok(panelResponse.ok && panel.version === fixture.panel_version && panel.state === "available");
  const headers = {
    origin, cookie: panelResponse.headers.get("set-cookie").split(";")[0],
    "x-csrf-token": panel.csrf_token,
  };
  const chat = {
    context_id: conversation.id, message: fixture.cases[0].request, client_request_id: "guide-fixture",
    model_choice: panel.choice, guide_client: panel.version, guide_binding: panel.binding,
  };
  phase("hosted-guide-draft");
  ok((await api("/chat", chat)).status === 403);
  for (const stale of [{ model_choice: { ...panel.choice, revision: "stale" } }, { guide_binding: "old" }]) {
    const denied = await api("/chat", { ...chat, ...stale }, 25000, headers);
    ok(denied.status === 409 && (await denied.json()).code === "model_guide_conflict");
  }
  ok(await readFile("relay/builtin", "utf8") === priorCalls);
  const response = await api("/chat", chat, 25000, headers);
  phase("hosted-guide-draft-http-" + response.status);
  const stream = await response.text();
  ok(response.ok && stream.trim().endsWith("data: [DONE]"));
  const events = stream.split("\n").filter(line => line.startsWith("data: {"))
    .map(line => JSON.parse(line.slice(6)));
  ok(!events.some(event => ["fatal", "approval_required", "guide_suggestion", "guide_updated"].includes(event.type)));
  const reviews = events.filter(event => event.type === fixture.browser_event);
  ok(reviews.length === 1 && reviews[0].require_user_input === false);
  const { review_id, guide, diff } = reviews[0];
  ok(review_id && guide.action === "replace" && guide.before === before && guide.after === after);
  const calls = await readFile("relay/builtin", "utf8");
  ok(calls === priorCalls + "c" && head() === start);
  const persisted = await api("/conversations/" + conversation.id + "/history");
  ok(persisted.ok);
  const history = await persisted.text();
  ok(history.includes(chat.message));
  ok(![before, after, review_id, "guide_review"].some(value => history.includes(value)));
  const decide = (decision, extra = {}, auth = headers) =>
    api("/models/guide/review", { review_id, decision, ...extra }, 25000, auth);
  phase("hosted-guide-approval");
  ok((await decide("approve", {}, {})).status === 403);
  ok((await decide("approve", {}, { ...headers, authorization: "Bearer fixture" })).status === 403);
  ok((await decide("approve", { after: "client override" })).status === 400);
  ok(head() === start && !(await pool.query("SELECT 1 FROM guide_publications WHERE id=$1", [review_id])).rowCount);
  ok((await (await decide("approve")).json()).status === "applied");
  const published = head();
  ok(remote("rev-parse", "HEAD^") === start);
  ok(remote("diff", "--name-only", start, published) === target);
  ok(remote("diff", "--text", "--full-index", "--no-renames", start, published) === diff.trim());
  ok(remote("show", "HEAD:" + target) === initial.replace(before, after));
  ok((await (await decide("approve")).json()).status === "applied" && head() === published);
  phase("hosted-guide-undo");
  ok((await (await decide("undo")).json()).status === "applied");
  ok(remote("rev-parse", "HEAD^") === published);
  ok(remote("rev-parse", "HEAD^{tree}") === remote("rev-parse", start + "^{tree}"));
  ok((await readFile("relay/builtin", "utf8")) === calls);
  console.log("Hosted guide E2E passed. One adopted edit and one exact undo.");
}
