// Optional hosted BYOK journey. The only provider traffic is synthetic.
import { randomBytes } from "node:crypto";
import { readFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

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

function fakePersonalProvider() {
  const counts = { verify: 0, title: 0, chat: 0, tools: 0, switched: 0, attachment: 0, invalid: 0 };
  const original = globalThis.fetch;
  let oldCore = false;
  globalThis.fetch = async (input, options) => {
    const url = new URL(input.url ?? input);
    if (oldCore && url.pathname === "/agent/v1/capabilities") return new Response(null, { status: 404 });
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
      if (text.includes(personalChat)) return tool("ledger_find_accounts", { query: "Demo" });
      if (text.includes(attachmentChat)) return tool("attachment_read", { attachment_id: "att_0" });
      if (text.includes("after-switch")) {
        check(JSON.stringify(body.messages).includes(previous));
        counts.switched++;
      }
      if (text.includes("interrupt-marker")) return completion({ content: "partial" }, "stop", true);
      if (text.includes(approvalChat)) return tool("ledger_import_transactions", {
        transactions_text: '2025-02-01 * "Review"\n  Expenses:Demo  4 USD\n  Assets:Demo  -4 USD',
        commit_message: "Fixture",
      });
      return completion({ content: answer });
    } catch {
      counts.invalid++;
      throw new Error("invalid-fixture-call");
    }
  };
  return { counts, setOldCore: value => { oldCore = value; }, close: () => { globalThis.fetch = original; } };
}

export async function modelJourneys(browser, origin, head, pool, config, api, phase) {
  const shots = process.env.CHAT_TEST_SCREENSHOTS;
  if (shots) await mkdir(shots, { recursive: true });
  const { counts, setOldCore, close } = fakePersonalProvider();
  let errors = 0;
  async function tab(locale) {
    const page = await browser.newPage({ locale, viewport: { width: 1360, height: 868 } });
    page.setDefaultTimeout(9000);
    page.on("pageerror", () => { errors++; });
    await page.route("**/*", route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    return page;
  }
  async function capture(page, label) {
    await page.waitForTimeout(260);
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
  async function send(text, failure = false) {
    await input.fill(text);
    const [response] = await Promise.all([page.waitForResponse(origin + "/api/chat"), input.press("Enter")]);
    const events = await response.text();
    check(response.ok() && !events.includes(token) && events.includes("[DONE]"));
    check(events.includes('"type":"fatal"') === failure);
    return response.headers()["x-context-id"];
  }
  try {
    phase("hosted-builtin");
    await page.goto(origin + "/playground");
    const initial = await send(previous);
    await page.locator(".timeline").getByText("Ready.", { exact: true }).waitFor();
    await page.locator(".sidebar").getByText("上月结账记录").waitFor();
    check(initial && await builtinCalls() === 2 && !counts.chat && !counts.title);
    const originalChoice = await choice(initial);
    phase("hosted-settings");
    await input.fill("文本草稿");
    await select("/models");
    await action("add").click();
    await page.selectOption("#model-provider", "deepseek");
    await capture(page, "empty");
    phase("hosted-verify");
    await page.fill("#model-key", token);
    await action("verify").click();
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
    await capture(page, "chat");
    await page.setViewportSize({ width: 390, height: 844 });
    await capture(page, "chat-mobile");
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
    check(await send(attachmentChat) === personal);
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
    await capture(page, "approval");
    const before = head();
    await select("/models");
    await action("restore").click();
    await action("confirm").click();
    await action("default").waitFor();
    check((await choice(personal)).id === savedChoice.id);
    await action("remove").click();
    await action("confirm").click();
    await action("add").waitFor();
    await select("/conversations/" + personal);
    await page.locator(".model-controls__warning").waitFor();
    check(!await input.count());
    const [published] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith("/confirm")), page.locator(".review-composer__commit").click(),
    ]);
    check(published.ok() && before !== head() && counts.chat === 7 && await builtinCalls() === 2);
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
