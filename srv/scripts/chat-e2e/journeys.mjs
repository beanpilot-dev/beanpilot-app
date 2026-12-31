import assert from "node:assert/strict";

const prompt = "First **message**\n\n  <draft>";
const title = "Fixture conversation";

// Chromium can deliver the full no-store SSE body to fetch while refusing
// Network.getResponseBody over CDP. Check a clone in this synthetic page
// without changing caching, intercepting chunks or issuing a second POST.
export async function observeChat(page) {
  await page.addInitScript(() => {
    const fetch = window.fetch;
    window.fetch = (...args) => {
      const request = fetch(...args);
      if (args[0] === "/api/chat") {
        window.fixtureStream = request.then(res => res.clone().text()).catch(() => "");
      }
      return request;
    };
  });
}

export async function readChat(page, response) {
  assert(response.ok() && response.headers()["cache-control"] === "no-store");
  return page.evaluate(() => window.fixtureStream);
}

async function expectDraft(page, origin) {
  await page.waitForURL(origin + "/playground");
  await page.locator(".conversation-empty").waitFor();
  await page.locator(".sidebar [aria-current=page]").filter({ hasText: "New conversation" }).waitFor();
  const input = page.getByRole("textbox");
  // The draft can render while the ledger guide is still loading.
  await input.and(page.locator(":enabled")).waitFor();
  assert(await input.isEditable() && await input.inputValue() === "");
  assert(await page.locator(".tl-entry").count() === 0);
}

async function expectTranscript(page, url) {
  await page.waitForURL(url);
  await page.locator(".timeline").getByText("Ready.", { exact: true }).waitFor();
  assert(await page.locator(".tl-entry--user .tl-entry__text").textContent() === prompt);
  assert(await page.locator(".tl-entry").count() === 2);
  await page.locator(".sidebar [aria-current=page]").getByText(title, { exact: true }).waitFor();
}

export async function reloadHistory(page, origin, id) {
  // Finishing a chat can trigger the same history URL in the old document.
  const navigation = page.waitForEvent("framenavigated", (frame) => frame === page.mainFrame());
  const [request] = await Promise.all([
    navigation.then(() => page.waitForRequest(origin + "/api/conversations/" + id + "/history?after=0")),
    page.reload(),
  ]);
  const response = await request.response();
  assert(response?.ok());
  const snapshot = await response.json();
  assert(snapshot.conversation.id === id);
  return snapshot;
}

export async function firstMessage(page, origin, api) {
  const conversations = async () => (await api("/conversations")).json();
  const previous = new Set((await conversations()).map((item) => item.id));
  await page.goto(origin + "/playground");
  await expectDraft(page, origin);
  const draftHistoryLength = await page.evaluate(() => history.length);
  const input = page.getByRole("textbox");
  await input.fill(prompt);
  const [chat] = await Promise.all([
    page.waitForResponse(origin + "/api/chat"),
    input.press("Enter"),
  ]);
  const payload = chat.request().postDataJSON();
  assert(!payload.context_id && payload.client_request_id && payload.message === prompt);
  assert((await readChat(page, chat)).trim().endsWith("data: [DONE]"));
  const created = (await conversations()).filter((item) => !previous.has(item.id));
  assert(created.length === 1);
  const { id } = created[0];
  const url = origin + "/conversations/" + id;
  await expectTranscript(page, url);
  // Creating a conversation replaces the transient draft in browser history.
  assert(await page.evaluate(() => history.length) === draftHistoryLength);

  const snapshot = await reloadHistory(page, origin, id);
  const [run] = snapshot.agent_runs;
  assert(snapshot.agent_runs.length === 1 && run.status === "succeeded");
  assert(run.client_request_id === payload.client_request_id);
  assert(snapshot.conversation.name === title);
  assert(snapshot.requires_user_input === false);
  const [user, assistant] = snapshot.structured_messages;
  assert(snapshot.structured_messages.length === 2);
  assert(user.role === "user" && user.content === prompt);
  assert(assistant.role === "assistant" && assistant.content === "Ready.");
  await expectTranscript(page, url);
  return id;
}

export async function leaveBeforeFirstId(page, origin, api) {
  const conversations = async () => (await api("/conversations")).json();
  const previous = new Set((await conversations()).map((item) => item.id));
  await page.goto(origin + "/playground");
  await expectDraft(page, origin);
  const gate = Promise.withResolvers();
  const endpoint = origin + "/api/chat";
  await page.route(endpoint, async route => {
    await gate.promise;
    await route.continue();
  }, { times: 1 });
  await page.getByRole("textbox").fill(prompt);
  try {
    await Promise.all([page.waitForRequest(endpoint), page.getByRole("textbox").press("Enter")]);
    await page.locator('.sidebar a[href="/mcp"]').click();
    await page.locator("#mcp-connections").waitFor();
  } finally {
    gate.resolve();
  }
  const response = await page.waitForResponse(endpoint);
  assert((await readChat(page, response)).trim().endsWith("data: [DONE]"));
  const created = (await conversations()).filter((item) => !previous.has(item.id));
  assert(created.length === 1);
  const path = "/conversations/" + created[0].id;
  await page.locator(`.sidebar [href="${path}"]`).waitFor();
  assert(page.url() === origin + "/mcp");
  await page.goBack();
  await expectTranscript(page, origin + path);
  await page.goForward();
  await page.waitForURL(origin + "/mcp");
  await page.locator(".sidebar__add").click();
  await expectDraft(page, origin);
}

export async function navigateConversations(page, origin, id) {
  const url = origin + "/conversations/" + id;
  await page.getByRole("button", { name: "New conversation" }).click();
  await expectDraft(page, origin);
  await page.goBack();
  await expectTranscript(page, url);
  await page.goForward();
  await expectDraft(page, origin);
  await page.locator(".sidebar").getByText(title, { exact: true }).click();
  await expectTranscript(page, url);

  const start = await page.evaluate(() => performance.timeOrigin);
  const input = page.getByRole("textbox");
  await input.fill("Unsent draft");
  await page.locator('.sidebar a[href="/mcp"]').click();
  await page.locator("#mcp-connections").waitFor();
  await page.getByRole("heading", { name: "MCP connections", exact: true }).waitFor();
  // This fixture intentionally omits the GitHub health check. Retain the
  // dependency warning, with no ledger summary between Add and the list.
  await page.locator(".mcp-management__heading + .mcp-management__dependency ~ .mcp-management__list-heading").waitFor();
  assert(!await page.locator(".mcp-management__ledger").count());
  await page.locator('.sidebar a[href="/"]').click();
  await page.locator(".workspace-overview__heading").waitFor();
  await page.locator(".sidebar__add").click();
  await expectDraft(page, origin);
  await page.locator(".sidebar").getByText(title, { exact: true }).click();
  await expectTranscript(page, url);
  assert(await input.inputValue() === "Unsent draft");
  assert(await page.evaluate(() => performance.timeOrigin) === start);
  assert(await page.locator('.sidebar [aria-current="page"]').count() === 1);

  const [missing] = await Promise.all([
    page.waitForResponse(origin + "/api/conversations/missing"),
    page.goto(origin + "/conversations/missing"),
  ]);
  assert(missing.status() === 404);
  await expectDraft(page, origin);
  // Back must leave the fallback draft without revisiting the broken link.
  await page.goBack();
  await expectTranscript(page, url);
}

export async function lateTitle(page, origin, releaseTitle) {
  await page.goto(origin + "/playground");
  await expectDraft(page, origin);
  // Neither creation nor a saved title should depend on a list refresh.
  const listUrl = origin + "/api/conversations";
  const failList = (route) => route.fulfill({ status: 503, json: {} });
  await page.route(listUrl, failList);
  try {
    await checkLateTitle(page, origin, releaseTitle);
  } finally {
    await page.unroute(listUrl, failList);
  }
}

async function checkLateTitle(page, origin, releaseTitle) {
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  const input = page.getByRole("textbox");
  await input.fill("fixture-late-title");
  const [chat] = await Promise.all([
    page.waitForResponse(origin + "/api/chat"),
    input.press("Enter"),
  ]);
  const stream = await readChat(page, chat);
  assert(stream.trim().endsWith("data: [DONE]") && !stream.includes("conversation_title_updated"));
  await page.waitForURL(origin + "/conversations/*");
  const url = page.url();
  const selected = page.locator(".sidebar [aria-current=page]");
  const heading = page.locator(".topbar__title");
  await selected.getByText("Generating title...", { exact: true }).waitFor();
  await page.locator(".timeline").getByText("Ready.", { exact: true }).waitFor();
  assert(await heading.textContent() === "Generating title...");
  await input.fill("Unsent follow-up");

  releaseTitle();
  await selected.getByText("Late title", { exact: true }).waitFor();
  await heading.filter({ hasText: /^Late title$/ }).waitFor();
  assert(page.url() === url && await page.evaluate(() => performance.timeOrigin) === documentStart);
  assert(await input.inputValue() === "Unsent follow-up");

  await page.getByRole("button", { name: "New conversation" }).click();
  await expectDraft(page, origin);
  await page.locator(".sidebar").getByText("Late title", { exact: true }).click();
  await page.waitForURL(url);
  await heading.filter({ hasText: /^Late title$/ }).waitFor();
}

async function expectDiscarded(page) {
  await page.getByRole("status").getByText("Discarded", { exact: true }).waitFor();
  await page.locator(".ui-action-event").waitFor();
  assert(await page.locator(".review-composer__actions").count() === 0);
  // The model recipient and guide binding are rechecked after a decision.
  await page.locator("textarea:enabled").waitFor();
  assert(await page.getByRole("textbox").isEditable());
}

export async function discardPreview(page, origin, id, actionId) {
  await page.goto(origin + "/conversations/" + id);
  await page.locator(".review-composer__commit").waitFor();
  assert.equal(await page.getByRole("textbox").count(), 1);
  const review = page.getByRole("article").filter({ has: page.locator(".review-composer__commit") });
  const row = page.locator(`.sidebar [href="/conversations/${id}"]`);
  await row.locator(".sidebar__item__badge").waitFor();
  const [response] = await Promise.all([
    page.waitForResponse(origin + "/api/pending-actions/" + actionId + "/discard"),
    review.getByRole("button", { name: "Reject", exact: true }).click(),
  ]);
  assert(response.ok() && (await response.json()).pending_action.state === "discarded");
  await expectDiscarded(page);
  await page.locator('.sidebar a[href="/mcp"]').click();
  await page.locator("#mcp-connections").waitFor();
  await row.locator(".sidebar__item__badge").waitFor({ state: "detached" });
  await row.click();
  await expectDiscarded(page);

  const snapshot = await reloadHistory(page, origin, id);
  assert(!snapshot.requires_user_input && snapshot.pending_actions.length === 0);
  assert(snapshot.active_pending_action === null);
  const receipts = snapshot.structured_messages.filter((row) => row.source === "ui_action");
  const resolutions = snapshot.structured_messages.filter((row) => row.source === "pending_action_resolution");
  assert(receipts.length === 1 && receipts[0].role === "system");
  assert(receipts[0].blocks.some((block) => block.type === "ui_action"
    && block.action === "cancel" && block.pending_action_id === actionId));
  assert(resolutions.length === 1 && resolutions[0].blocks.some((block) =>
    block.type === "pending_action_summary" && block.pending_action.id === actionId
    && block.pending_action.state === "discarded"));
  await expectDiscarded(page);
}
