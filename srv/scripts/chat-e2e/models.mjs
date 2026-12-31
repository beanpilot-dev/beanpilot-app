// Optional hosted BYOK journey. The only provider traffic is synthetic.
import { randomBytes } from "node:crypto";
import { readFile, mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { observeChat, readChat } from "./journeys.mjs";

function check(ok) {
  if (!ok) {
    const error = new Error("model-journey-failed");
    Error.captureStackTrace(error, check);
    throw error;
  }
}

const token = randomBytes(32).toString("base64url");
const personalChat = "帮我检查一下账本里常用的账户。";
const attachmentChat = "这是本月的账单，帮我核对一下。";
const approvalChat = "把漏掉的那笔消费补上，先给我看一下。";
const reviewExplanation = "工作餐科目还没开立，已放进同一份审批。";
const previous = "上一次的结账日是哪天？";
const title = "月末账本核对";
const answer = "已检查账本中的账户。你可以继续发来本月的账单，我会先准备变更供你确认。";
const uploadMarker = "simulation-attachment-redaction";
const builtinCalls = async () => (await readFile("relay/builtin", "utf8")).length;

function completion(content, reason = "stop", truncate = false) {
  const shape = { id: "fixture", model: "deepseek-flash", created: 1 };
  const frame = (delta, finish_reason) => "data: " + JSON.stringify({
    ...shape, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }],
  }) + "\n\n";
  const first = frame({ role: "assistant", ...content }, null);
  const end = truncate ? "" : frame({}, reason) + "data: [DONE]\n\n";
  return new Response(first + end, { headers: { "content-type": "text/event-stream" } });
}

function tool(name, args) {
  return completion({ tool_calls: [{
    type: "function", id: "call_" + name, index: 0,
    function: { name, arguments: JSON.stringify(args) },
  }] }, "tool_calls");
}

function fakePersonalProvider(toolDetails) {
  const counts = { verify: 0, title: 0, chat: 0, tools: 0, switched: 0, attachment: 0, invalid: 0 };
  const original = globalThis.fetch;
  let oldCore = false;
  let preflightFailure;
  globalThis.fetch = async (input, options) => {
    const url = new URL(input.url ?? input);
    if (oldCore && url.pathname === "/agent/v1/capabilities") return new Response(null, { status: 404 });
    if (preflightFailure && url.pathname === "/ledger/v1/execute" && JSON.parse(options.body).operation === "preflight") {
      const code = preflightFailure;
      preflightFailure = undefined;
      if (code === "timeout") throw new DOMException(token, "TimeoutError");
      return Response.json({ status: "error", error: { code, message: token } });
    }
    if (url.protocol === "http:" && url.hostname === "127.0.0.1") return original(input, options);
    try {
      check(url.href === "https://api.deepseek.com/v1/chat/completions");
      check(options.redirect === "manual" && options.headers.Authorization === "Bearer " + token);
      const body = JSON.parse(options.body);
      check(body.model === "deepseek-flash" && body.thinking.type === "disabled");
      if (!body.stream) {
        const verifying = body.messages.length === 1 && body.messages[0].content === "Reply OK.";
        if (verifying) counts.verify++;
        else {
          check(!body.tools && body.messages.at(-1).content === personalChat);
          counts.title++;
        }
        return Response.json({
          id: "title", object: "chat.completion", created: 1, model: body.model,
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: verifying ? "OK" : title } }],
        });
      }
      counts.chat++;
      const last = body.messages.at(-1);
      const text = JSON.stringify(last.content);
      if (last.role === "tool") {
        counts.tools++;
        if (last.tool_call_id === "call_attachment_read") {
          check(text.includes(uploadMarker));
          counts.attachment++;
        } else check(text.includes("Demo"));
        return completion({ content: answer });
      }
      if (text.includes(personalChat)) return tool("ledger_accounts", { query: "Demo" });
      if (text.includes(attachmentChat)) return tool("attachment_read", { attachment_id: "att_0" });
      if (text.includes("after-switch")) {
        check(JSON.stringify(body.messages).includes(previous));
        counts.switched++;
      }
      if (text.includes("interrupt-marker")) return completion({ content: "partial" }, "stop", true);
      if (text.includes(approvalChat)) return tool("prepare_change_set", {
        expected_head_sha: /Current ledger head_sha = ([0-9a-f]{40})/.exec(body.messages[0].content)?.[1],
        ...(toolDetails && { assistant_answer: reviewExplanation }),
        operations: toolDetails ? [
          { op: "insert", directive: "2025-02-01 open Expenses:Demo:Lunch USD" },
          { op: "insert", directive: '2025-02-01 * "工作餐"\n  Expenses:Demo:Lunch  4 USD\n  Assets:Demo  -4 USD' },
        ] : [{ op: "insert", directive: '2025-02-01 * "Review"\n  Expenses:Demo  4 USD\n  Assets:Demo  -4 USD' }],
      });
      return completion({ content: answer });
    } catch {
      counts.invalid++;
      throw new Error("invalid-fixture-call");
    }
  };
  return {
    counts, setOldCore: value => { oldCore = value; },
    failPreflight: code => { preflightFailure = code; },
    close: () => { globalThis.fetch = original; },
  };
}

export async function modelJourneys(browser, origin, head, pool, config, api, phase) {
  const toolDetails = process.env.CHAT_TEST_TOOL_DETAILS === "1";
  const shots = process.env.CHAT_TEST_SCREENSHOTS;
  if (shots) await mkdir(shots, { recursive: true });
  const { counts, setOldCore, failPreflight, close } = fakePersonalProvider(toolDetails);
  let errors = 0;
  async function tab(locale) {
    const page = await browser.newPage({ locale, viewport: { width: 1360, height: 868 } });
    page.setDefaultTimeout(9000);
    page.on("pageerror", () => { errors++; });
    await observeChat(page);
    await page.route("**/*", route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    return page;
  }
  async function capture(page, label) {
    await page.waitForTimeout(260);
    if (toolDetails && /^(chat|prepared|approval|receipt|history)(-mobile)?$/.test(label)) {
      check(await page.evaluate(() => scrollY === 0 && document.documentElement.scrollHeight <= innerHeight + 1));
    }
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    check(await page.evaluate(secret => !JSON.stringify([localStorage, sessionStorage, location.href,
      document.body.textContent, document.body.innerHTML]).includes(secret), token));
    if (shots) await page.screenshot({ path: join(shots, "hosted-" + label + ".png") });
  }
  const page = await tab("zh-CN");
  const action = name => page.locator('[data-model-action="' + name + '"]');
  const input = page.locator("textarea");
  const select = path => page.locator('.sidebar a[href="' + path + '"]').click();
  async function choice(conversation) {
    const response = await api("/models?conversation_id=" + conversation);
    check(response.ok && response.headers.get("cache-control") === "no-store");
    const state = await response.json();
    check(state.selected.available && !JSON.stringify(state).includes(token));
    return { id: state.selected.id, revision: state.revision };
  }
  async function blocked(context_id, message, model_choice) {
    const response = await api("/chat", { context_id, message, model_choice, client_request_id: message });
    check(response.status === 409 && (await response.json()).code === "model_conflict");
  }
  let posts = 0;
  let historyRequests = 0;
  page.on("request", req => { if (req.url().endsWith("/tool-details")) historyRequests++; });
  page.on("request", req => { if (req.url() === origin + "/api/chat") posts++; });
  async function submit() {
    const [response] = await Promise.all([page.waitForResponse(origin + "/api/chat"), input.press("Enter")]);
    return response;
  }
  async function refuse(status, code, notice) {
    const text = await input.inputValue();
    const before = posts;
    const response = await submit();
    const body = await response.json();
    check(response.status() === status && body.code === code && body.request_id);
    check(!response.headers()["x-context-id"] && !JSON.stringify(body).includes(token));
    if (status !== 409) check(Object.keys(body).sort().join() === "code,request_id");
    await page.getByRole("alert").filter({ hasText: notice }).waitFor();
    check(await input.inputValue() === text && !await page.locator(".timeline").getByText(text).count());
    check(await page.getByText(notice).count() === 1 && posts === before + 1);
  }
  async function send(text, failure = false) {
    if (text !== undefined) await input.fill(text);
    const response = await submit();
    const events = await readChat(page, response);
    check(response.ok() && !events.includes(token) && events.includes("[DONE]"));
    check(events.includes('"type":"fatal"') === failure);
    return response.headers()["x-context-id"];
  }
  try {
    phase("hosted-repo-unreachable");
    await page.goto(origin + "/playground");
    await input.fill(previous);
    // Break only the throwaway bare origin mounted by run.sh. Exercise the
    // actual Git, runtime, HTTP and browser path before the first conversation.
    await rename("remote.git/HEAD", "remote.git/HEAD.held");
    try {
      await refuse(503, "REPO_UNREACHABLE", /暂时无法访问账本仓库/);
      check(!await page.locator(".timeline .tl-entry").count());
      check(!(await pool.query("SELECT 1 FROM conversations")).rowCount && await builtinCalls() === 0);
    } finally {
      await rename("remote.git/HEAD.held", "remote.git/HEAD");
    }
    phase("hosted-new-after-refusal");
    const timeOrigin = await page.evaluate(() => performance.timeOrigin);
    await page.locator(".sidebar__add").click();
    await page.locator("textarea:enabled").waitFor();
    check(page.url() === origin + "/playground" && await input.inputValue() === "");
    check(!await page.getByRole("alert").count() && !await page.locator(".timeline .tl-entry").count());
    check(await page.evaluate(() => performance.timeOrigin) === timeOrigin);
    await page.getByRole("button", { name: "恢复上次草稿" }).click();
    check(await input.inputValue() === previous && posts === 1);
    check(!(await pool.query("SELECT 1 FROM conversations")).rowCount && await builtinCalls() === 0);
    phase("hosted-builtin");
    const initial = await send();
    await page.locator(".timeline").getByText("Ready.", { exact: true }).waitFor();
    await page.locator(".sidebar").getByText("上月结账记录").waitFor();
    check(initial && posts === 2 && await builtinCalls() === 2 && !counts.chat && !counts.title);
    check(!await page.getByText(/暂时无法访问账本仓库/).count());
    const originalChoice = await choice(initial);
    phase("hosted-settings");
    await input.fill("文本草稿");
    await select("/models");
    await page.locator("#model-provider:enabled").waitFor();
    const model = page.locator("#model-name");
    const modelList = page.locator("#model-options");
    const modelOptions = modelList.locator('[role="option"]:not([data-custom])');
    const names = await modelOptions.count();
    check(names > 5 && await page.getByText(names + " 个模型", { exact: true }).count() === 1);
    if (toolDetails) await capture(page, "model-list");
    await page.fill("#model-key", "clear-on-model-change");
    await model.fill("6.3-astra");
    check(await modelOptions.count() === 1);
    await model.press("ArrowDown");
    await model.press("Enter");
    check(await model.inputValue() === "gpt-6.3-astra" && !await modelList.count());
    check(await page.inputValue("#model-key") === "" && !counts.verify);
    await model.fill("cancelled");
    await model.press("Escape");
    check(await model.inputValue() === "gpt-6.3-astra");
    check(await page.locator("#model-provider option").count() > 200);
    phase("hosted-provider-directory");
    await page.fill("#model-key", "clear-on-search-selection");
    await page.getByRole("button", { name: "查找服务商或模型" }).click();
    const directory = page.getByRole("dialog");
    await directory.getByRole("searchbox").fill("anthropic claude-sonnet-4-6");
    await directory.getByRole("button").filter({ hasText: "api.anthropic.com" }).first().click();
    check(await page.inputValue("#model-provider") === "anthropic");
    check(await page.inputValue("#model-name") === "claude-sonnet-4-6");
    check(await page.inputValue("#model-key") === "" && !counts.verify);
    await page.locator(".model-privacy").getByText("api.anthropic.com", { exact: true }).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "查找服务商或模型" }).click();
    await directory.getByRole("searchbox").fill("openrouter.ai");
    await directory.getByRole("button").filter({ hasText: "openrouter.ai" }).first().click();
    check(await page.inputValue("#model-provider") === "openrouter");
    await capture(page, "directory-mobile");
    await page.setViewportSize({ width: 1360, height: 868 });
    await model.fill("org/fixture:1");
    await modelList.locator("[data-custom]").click();
    check(await model.inputValue() === "org/fixture:1" && !counts.verify);
    await page.fill("#model-key", "clear-on-recipient-change");
    await page.selectOption("#model-provider", "deepseek");
    check(await page.inputValue("#model-key") === "" && await model.inputValue() !== "org/fixture:1");
    await capture(page, "empty");
    phase("hosted-verify");
    await page.fill("#model-key", token);
    const [probe] = await Promise.all([
      page.waitForRequest(origin + "/api/models/verify"), action("verify").click(),
    ]);
    check(/^[A-Za-z0-9_-]{43}$/.test(probe.postDataJSON().recipient_id));
    await action("save").waitFor();
    check((await page.inputValue("#model-key")) === "" && counts.verify === 1 && !counts.invalid);
    phase("hosted-save");
    await action("save").click();
    await action("default").click();
    const stored = await pool.query("SELECT * FROM personal_model_credentials");
    check(stored.rowCount === 1 && !JSON.stringify(stored.rows).includes(token));
    check(!counts.chat && !counts.title && await builtinCalls() === 2);
    await action("confirm").click();
    await action("restore").waitFor();
    await capture(page, "models");
    const en = await tab("en-US");
    await en.goto(origin + "/models");
    await en.locator('[data-model-action="restore"]').waitFor();
    await capture(en, "en");
    await en.setViewportSize({ width: 390, height: 844 });
    await capture(en, "en-mobile");
    await en.close();
    await page.setViewportSize({ width: 390, height: 844 });
    await capture(page, "mobile");
    await page.setViewportSize({ width: 1360, height: 868 });
    phase("hosted-draft");
    await select("/conversations/" + initial);
    await action("pick").filter({ hasText: "gpt-4o" }).waitFor();
    check(await input.inputValue() === "文本草稿");
    await page.locator(".sidebar__add").click();
    await action("pick").filter({ hasText: "deepseek-flash" }).waitFor();
    phase("hosted-personal");
    const personal = await send(personalChat);
    check(personal && initial !== personal);
    await page.locator(".timeline").getByText(answer).waitFor();
    await page.locator(".sidebar").getByText(title).waitFor();
    check(counts.title === 1 && counts.chat === 2 && counts.tools === 1 && await builtinCalls() === 2);
    if (toolDetails) {
      phase("hosted-tool-detail");
      const trace = page.locator(".processing-trace").filter({ hasText: "ledger_accounts" });
      await trace.locator(":scope > details > summary").click();
      const call = trace.locator("summary.tool-step").filter({ hasText: "ledger_accounts" });
      await call.click();
      const payload = trace.locator(".tool-payload");
      await payload.getByText("调用参数").waitFor();
      await payload.getByText("返回结果").waitFor();
      check(await payload.getByText("Demo", { exact: true }).count() === 1);
      check((await payload.innerText()).includes("Expenses:Demo"));
      check(await call.evaluate(row => row.getBoundingClientRect().height <= 37));
      await payload.getByRole("button", { name: "JSON" }).click();
      const columns = await payload.locator("pre").allTextContents();
      check(JSON.parse(columns[0]).query === "Demo"
        && JSON.parse(columns[1]).rows.some(row => row.account_name === "Expenses:Demo"));
      check(!await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]).includes("account_name")));
      check(historyRequests === 0);
      await payload.getByRole("button", { name: "JSON" }).click();
    }
    await capture(page, "chat");
    await page.setViewportSize({ width: 390, height: 844 });
    await capture(page, "chat-mobile");
    if (toolDetails) {
      const call = page.locator("summary.tool-step").filter({ hasText: "ledger_accounts" });
      check(await call.evaluate(row => row.getBoundingClientRect().height >= 44));
      await page.reload();
      const trace = page.locator(".processing-trace").filter({ hasText: "ledger_accounts" });
      await trace.locator(":scope > details > summary").click();
      await trace.locator("div.tool-step").filter({ hasText: "ledger_accounts" }).waitFor();
      check(!await trace.locator(".tool-payload, summary.tool-step").count() && !historyRequests);
      check(counts.chat === 2 && counts.tools === 1);
    }
    await page.setViewportSize({ width: 1360, height: 868 });
    phase("hosted-incompatible");
    const savedChoice = await choice(personal);
    setOldCore(true);
    await blocked(personal, "old-core", savedChoice);
    setOldCore(false);
    await blocked(personal, "old-client");
    check(counts.chat === 2 && await builtinCalls() === 2);
    phase("hosted-attachment");
    await page.locator('input[type="file"]').setInputFiles({
      name: "test.txt", mimeType: "text/plain", buffer: Buffer.from(uploadMarker),
    });
    await page.locator(".review-composer__file-tag").waitFor();
    await input.fill(attachmentChat);
    phase("hosted-preflight-existing");
    const runCount = async () => (await pool.query("SELECT count(*) FROM agent_runs")).rows[0].count;
    const priorRuns = await runCount();
    failPreflight("REPO_AUTH_FAILED");
    await refuse(403, "REPO_AUTH_FAILED", /账本仓库拒绝访问/);
    await page.getByRole("alert").getByRole("button").click();
    failPreflight("timeout");
    await refuse(503, "LEDGER_UNAVAILABLE", /暂时无法检查账本/);
    failPreflight("BINDING_MISMATCH");
    await refuse(409, "model_guide_conflict", /账本或模型已变更/);
    await page.locator("textarea:enabled").waitFor();
    check(await runCount() === priorRuns && counts.chat === 2);
    check(await input.inputValue() === attachmentChat && await page.locator(".review-composer__file-tag").count() === 1);
    phase("hosted-refusal-after-navigation");
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    await page.route(origin + "/api/chat", async route => {
      const response = await route.fetch();
      await hold;
      await route.fulfill({ response });
    }, { times: 1 });
    failPreflight("timeout");
    const pending = page.waitForResponse(origin + "/api/chat");
    await Promise.all([page.waitForRequest(origin + "/api/chat"), input.press("Enter")]);
    const beforeNew = posts;
    await page.locator(".sidebar__add").click();
    await page.waitForURL(origin + "/playground");
    await page.locator("textarea:enabled").waitFor();
    check(await input.inputValue() === "" && !await page.locator(".review-composer__file-tag").count());
    check(!await page.getByRole("alert").count() && !await page.getByRole("button", { name: "恢复上次草稿" }).count());
    await input.fill("draft after navigating");
    release();
    check((await pending).status() === 503);
    await page.waitForFunction(id => !localStorage.getItem("chat_pending_request_" + id), personal);
    check(await input.inputValue() === "draft after navigating" && !await page.getByRole("alert").count());
    await input.fill("");
    await select("/conversations/" + personal);
    await page.locator("textarea:enabled").waitFor();
    check(await input.inputValue() === attachmentChat && await page.locator(".review-composer__file-tag").count() === 1);
    check(posts === beforeNew && await runCount() === priorRuns);
    check(await send() === personal);
    check(!await page.getByRole("alert").count());
    check(counts.attachment === 1 && counts.chat === 4 && await builtinCalls() === 2);
    phase("hosted-switch");
    await select("/conversations/" + initial);
    await action("pick").click();
    await action("switch").filter({ hasText: "deepseek-flash" }).click();
    await capture(page, "switch");
    await page.keyboard.press("Escape");
    check((await choice(initial)).id === originalChoice.id);
    await action("pick").click();
    await action("switch").filter({ hasText: "deepseek-flash" }).click();
    await action("confirm").click();
    await action("pick").filter({ hasText: "deepseek-flash" }).waitFor();
    const switchedChoice = await choice(initial);
    await blocked(initial, "stale-tab", originalChoice);
    check(counts.chat === 4 && await builtinCalls() === 2);
    check(await send("after-switch") === initial);
    check(counts.switched === 1);
    phase("hosted-interruption");
    check(await send("interrupt-marker", true) === initial);
    check(counts.chat === 6 && await builtinCalls() === 2);
    phase("hosted-approved-after-revocation");
    await select("/conversations/" + personal);
    check(await send(approvalChat) === personal);
    await page.locator(".review-composer__commit").waitFor();
    await page.locator(".review-artifact, .change-set-card").filter({ hasText: "Expenses:Demo" }).first().waitFor();
    if (toolDetails) {
      phase("hosted-tool-review");
      const trace = page.locator(".processing-trace").filter({ hasText: "prepare_change_set" });
      await trace.locator(":scope > details > summary").click();
      const prepared = trace.locator("summary.tool-step").filter({ hasText: "已生成审批" });
      await prepared.click();
      await trace.locator(".tool-payload a[href^='/approvals/chat/']").waitFor();
      check(!(await trace.innerText()).includes(reviewExplanation));
      check(await page.getByText(reviewExplanation, { exact: true }).count() === 1);
      await page.getByText("bean-check 校验通过", { exact: true }).first().waitFor();
      check(await prepared.evaluate(row => row.getBoundingClientRect().height <= 37));
      await capture(page, "prepared");
      await prepared.click();
      await page.locator(".timeline").evaluate(list => { list.scrollTop = list.scrollHeight; });
      await page.locator(".review-composer__commit").waitFor();
    }
    await capture(page, "approval");
    if (toolDetails) {
      phase("hosted-review-layout");
      const balances = page.locator(".ledger-balances");
      const diff = page.locator(".ledger-changes__diff");
      check(await balances.locator("tbody tr").count() === 2);
      check(await balances.locator(".ledger-balances__opened").count() === 1);
      const summary = await page.locator(".ledger-changes").innerText();
      check(summary.includes("工作餐") && !summary.includes(" open ") && !summary.includes("→")
        && summary.split("Expenses:Demo:Lunch").length === 2);
      check(await diff.count() === 1 && !await diff.evaluate(element => element.open));
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator(".timeline").evaluate(list => { list.scrollTop = list.scrollHeight; });
      await capture(page, "approval-mobile");
      check(await balances.evaluate(table => table.scrollWidth <= table.clientWidth + 1));
      await diff.locator(":scope > summary").click();
      check(await diff.evaluate(element => element.open
        && element.innerText.split("2025-02-01 open Expenses:Demo:Lunch USD").length === 2));
      await diff.locator(":scope > summary").click();
      await page.setViewportSize({ width: 1360, height: 868 });
    }
    const before = head();
    await select("/models");
    await action("restore").click();
    await action("confirm").click();
    await action("default").waitFor();
    check((await choice(personal)).id === savedChoice.id);
    await action("remove").click();
    await action("confirm").click();
    await page.locator("#model-provider:enabled").waitFor();
    await select("/conversations/" + personal);
    await page.locator(".model-controls__warning").waitFor();
    check(!await input.count());
    const [published] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith("/confirm")), page.locator(".review-composer__commit").click(),
    ]);
    check(published.ok() && before !== head() && counts.chat === 7 && await builtinCalls() === 2);
    if (toolDetails) {
      phase("hosted-review-link");
      const link = page.locator(".previous-preview__closed a[href^='/approvals/chat/']");
      await link.waitFor();
      check(await page.getByText(reviewExplanation, { exact: true }).count() === 1);
      const receipt = page.locator(".approval-receipt--success");
      await receipt.locator(".approval-receipt__commit").waitFor();
      check(await receipt.evaluate(row => {
        const bounds = selector => row.querySelector(selector).getBoundingClientRect();
        return bounds(".approval-receipt__commit").left - bounds("header").right < 40;
      }));
      await capture(page, "receipt");
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator(".timeline").evaluate(list => { list.scrollTop = list.scrollHeight; });
      await capture(page, "receipt-mobile");
      await page.setViewportSize({ width: 1360, height: 868 });
      const target = await link.getAttribute("href");
      await link.click();
      await page.waitForURL(origin + target);
      await page.locator('.mcp-review__receipt[data-state=succeeded]').waitFor();
      await page.locator(`.approval-version summary[title="${head()}"]`).first().waitFor();
      check(!await page.locator(".review-composer__commit, .ledger-changes__diff").count());
      check(counts.chat === 7 && !historyRequests);
      await capture(page, "history");
      const english = await tab("en-US");
      await english.goto(origin + "/conversations/" + personal);
      const prepared = english.locator(".processing-trace").filter({ hasText: "prepare_change_set" });
      await prepared.locator(":scope > details > summary").click();
      const row = prepared.locator(".tool-step").filter({ hasText: "Prepare changes" });
      await row.waitFor();
      check(await row.evaluate(element => element.getBoundingClientRect().height <= 37));
      await english.close();
      await page.goBack();
      await link.waitFor();
    }
    check(!errors && !counts.invalid && counts.title === 1 && counts.verify === 1);
    const credentials = await pool.query("SELECT COUNT(*) FROM personal_model_credentials");
    check(credentials.rows[0].count === "0");
    await capture(page, "revoked");
    phase("hosted-disabled");
    config.personalModels = false;
    await blocked(initial, "disabled-personal");
    await blocked(initial, "disabled-stale", switchedChoice);
    check(counts.chat === 7 && await builtinCalls() === 2);
    const legacy = await (await api("/conversations", { name: "Fixture" })).json();
    check(legacy.id);
    const response = await api("/chat", { context_id: legacy.id, message: "old-builtin", client_request_id: "legacy" });
    const events = await response.text();
    check(response.ok && events.includes("[DONE]") && !events.includes('"type":"fatal"'));
    check(await builtinCalls() === 3 && counts.chat === 7 && !counts.invalid);
    console.log("Hosted personal model E2E passed", counts);
  } finally { close(); }
}
