import assert from "node:assert/strict";
import { config } from "../src/config.js";
import { dispatchChat, type ChatRequest } from "../src/services/agent.js";
import { ChatToolDetails } from "../src/services/chat-tool-details.js";
import { projectToolDetail } from "../src/services/tool-detail-contract.js";
import { approvalDetail, queryDetail, toolActivity } from "./tool-detail-fixture.js";

export async function verifyToolDetails() {
  const run = "tool-run";
  const tracker = new ChatToolDetails(run);
  tracker.observe(toolActivity(run, 1, "started"));
  tracker.observe(toolActivity(run, 2, "started"));
  tracker.observe(toolActivity(run, 3, "completed"));
  assert.equal(tracker.accept(queryDetail("other", 2, 3)), null);
  assert.equal(tracker.accept({ ...queryDetail(run, 2, 3), tool_name: "ledger_status" }), null);
  assert.equal(tracker.accept({ ...queryDetail(run, 2, 3), outcome: "failed" }), null);
  assert.deepEqual(tracker.accept(queryDetail(run, 2, 3)), queryDetail(run, 2, 3));
  assert.equal(tracker.accept(queryDetail(run, 2, 3)), null);
  assert.equal(tracker.accept(queryDetail(run, 1, 3)), null);
  tracker.observe(toolActivity(run, 4, "failed"));
  const retry = { ...queryDetail(run, 1, 4), outcome: "failed",
    result: { status: "repairable_error", error: "BQL_FAILED" } };
  assert.deepEqual(tracker.accept({ ...retry, result: { ...retry.result, message: "private raw error" } }),
    { ...retry, truncated: true });
  assert.equal(tracker.calls.length, 2);
  assert.equal(tracker.accept({ ...retry, tool_name: "unknown" }), null);
  const review = new ChatToolDetails(run);
  review.observe(toolActivity(run, 3, "started", "prepare_change_set"));
  review.observe(toolActivity(run, 4, "completed", "prepare_change_set"));
  assert.equal(review.accept({ ...approvalDetail(run), workflow_id: "untrusted" }, true), null);
  assert.deepEqual(review.finish("verified", false), { ...approvalDetail(run), workflow_id: "verified" });
  assert.equal(review.finish("verified", false), null);
  const skipped = new ChatToolDetails(run);
  skipped.observe(toolActivity(run, 1, "started", "prepare_guide_change"));
  skipped.observe(toolActivity(run, 2, "completed", "prepare_guide_change"));
  assert.equal(skipped.accept({ ...queryDetail(run), tool_name: "prepare_guide_change",
    arguments: { action: "add", after: "private" }, outcome: "guide_suggestion", result: {} }, false, true), null);
  assert.equal(skipped.finish(null, false), null, "an unavailable review must not be announced");
  assert.deepEqual(skipped.calls, []);

  const project = (fields: object) => projectToolDetail({ ...queryDetail(run), ...fields }, run);
  for (const [kind, summary] of [
    ["note", '2026-03-01 note Assets:Sample "canary note"'],
    ["open", "2026-03-01 open Assets:Sample CNY ; canary comment"],
  ]) {
    const facts = { kind, date: "2026-03-01", editable: true };
    const listing = project({ tool_name: "ledger_directives", arguments: { kind, text: summary },
      result: { status: "ok", rows: [{ ...facts, summary }] } });
    assert.deepEqual(listing?.arguments, { kind });
    assert.equal(listing?.truncated, true);
    assert.equal(project({ tool_name: "ledger_accounts", arguments: { query: summary }, result: { status: "ok" } }), null);
    const entry = { ...facts, accounts: ["Assets:Sample"] };
    const detail = project({ tool_name: "ledger_get_directive", arguments: { ref: "dir1_" + "a".repeat(64) },
      result: { status: "ok", entry: { ...entry, summary, directive: summary } } });
    assert.deepEqual(listing?.result, { status: "ok", rows: [facts] });
    assert.deepEqual(detail?.result, { status: "ok", entry });
    assert.doesNotMatch(JSON.stringify([listing, detail]), /canary/);
  }
  for (const query of ['2026-3-1 note Assets:Sample "canary"', '2026-03-26 ? "canary"',
    '2026-03-26 P "canary"', '2026-03-26 # "canary"', '2026-03-26* "canary"']) {
    assert.equal(project({ tool_name: "ledger_accounts", arguments: { query }, result: { status: "ok" } }), null);
  }
  for (const bad of [{ version: 2 }, { run_id: "other" }, { end_sequence: 1 }, { start_sequence: 1.1 },
    { tool_name: "__proto__" }, { outcome: "published" }, { arguments: [] }, { result: null },
    { outcome: "failed", result: { error: "untrusted" } }, { result: { rows: Array(33).fill({}) } },
    { result: { rows: [{ cells: [{ column: "source_file", value: "private" }] }] } },
    { arguments: {} },
    { arguments: { bql: "x".repeat(2049) } }, { unused: "界".repeat(6000) }]) assert.equal(project(bad), null);
  for (const value of ["sk-fixture", "ghp_fixture", "Bearer fixture", "token=abc", "signature",
    "Traceback", "input\nline", "https://private.invalid", "data/main.beancount", "{\"raw\":1}", "<think>hidden"]) {
    assert.equal(project({ result: { rows: [{ payee: value }] } }), null);
  }
  const row = { balance: "8 USD", cells: [{ column: "monthly_spend", value: "7 USD" }] };
  const clean = project({ result: { status: "ok", rows: [{ ...row, private_alias: "private" }] },
    arguments: { bql: "SELECT balance", reasoning: "private" }, pending_action: { signature: "private" } });
  assert.deepEqual(clean?.result, { status: "ok", rows: [row] });
  assert.deepEqual(clean?.arguments, { bql: "SELECT balance" });
  assert.equal(clean?.truncated, true);
  assert.doesNotMatch(JSON.stringify(clean), /private/);
  const attachment = project({ tool_name: "attachment_search", arguments: {
    attachment_id: "att_0", query: "private", filename: "private", max_matches: 3,
  }, result: { status: "SUCCESS", matches: ["private"], match_count: 1, content: "private" } });
  assert.deepEqual(attachment?.arguments, { attachment_id: "att_0", max_matches: 3 });
  assert.deepEqual(attachment?.result, { status: "SUCCESS", match_count: 1 });
  const position = { account: "Assets:Fixture", currency: "USD", before: "6", after: "8", delta: "2", cost: null };
  const impact = { positions: { rows: [position], total: 1, truncated: false } };
  const op = { op: "insert", kind: "transaction", date: "2026-03-01", accounts: ["Assets:Fixture"] };
  for (const bql of [
    "SELECT meta('label') AS total", "SELECT entry_meta('label') AS total", "SELECT any_meta('label') AS total",
    "SELECT open_meta(account, 'label') AS total", "SELECT CURRENCY_META(currency, 'label') AS total",
    "SELECT commodity_meta(currency, 'label') AS total", "SELECT new_type_meta('label') AS total",
    "SELECT comment AS total FROM #notes", 'SELECT comment AS total FROM "notes"',
  ]) {
    const page = { count: 1, rows: [{ total: "canary value" }] };
    const read = project({ arguments: { bql }, result: { status: "ok", ...page } });
    const preview = project({ tool_name: "ledger_simulate", arguments: { bql, operations: [op] },
      result: { status: "ok", query: page, impact } });
    const failed = project({ outcome: "failed", arguments: { bql },
      result: { status: "repairable_error", error: "BQL_FAILED" } });
    assert.deepEqual(read?.arguments, {});
    assert.deepEqual(read?.result, { status: "ok", count: 1 });
    assert.deepEqual(preview?.arguments, { operations: [op] });
    assert.deepEqual(preview?.result, { status: "ok", query: { count: 1 }, impact });
    assert.deepEqual(failed?.arguments, {});
    for (const item of [read, preview, failed]) {
      assert.equal(item?.truncated, true);
      assert.doesNotMatch(JSON.stringify(item), /canary|SELECT/);
      assert.deepEqual(projectToolDetail(item, run), item);
    }
    assert.equal(page.rows.length, 1, "read-time filtering must not mutate the source event");
  }
  const simulation = project({ tool_name: "ledger_simulate", arguments: { operations: [{ ...op, directive: "private" }] },
    result: { status: "ok", impact, opaque_payload: "private" } });
  assert.deepEqual(simulation?.result, { status: "ok", impact });
  assert.deepEqual(simulation?.arguments, { operations: [op] });
  for (const large of [false, true]) {
    const calls = new ChatToolDetails(run);
    for (let i = 1; i < 80; i += 2) {
      calls.observe(toolActivity(run, i, "started"));
      calls.observe(toolActivity(run, i + 1, "completed"));
      const item = queryDetail(run, i, i + 1);
      if (large) item.result = { status: "ok", rows: Array(20).fill({ payee: "界".repeat(240) }) };
      calls.accept(item);
    }
    assert(large ? calls.calls.length >= 8 && calls.calls.length < 10 : calls.calls.length === 32);
    assert(Buffer.byteLength(JSON.stringify(calls.calls)) <= 128 * 1024);
  }

  // A pre-upgrade Core can reject unknown request body fields. Negotiate
  // only via the authenticated chat header, never via an unbound route.
  const fetch = globalThis.fetch;
  const { ledgerRuntimeSecret, demo } = config;
  const request: ChatRequest = {
    user_id: "owner", api_key: "", query: "hello", conversation: { id: "conv" }, agent_run_id: run,
    repo: { url: "", token: "" }, messages: [], toolDetailVersion: 1,
    ledger: { entry_path: "", sidecar_main_path: "", sidecar_write_dir: "" },
    selection: { source: "builtin", userId: "owner", workspaceId: "workspace", provider: "builtin",
      bindingId: "hosted", domain: "builtin.invalid", credential_version: "", model: "fixture", revision: "v1" },
  };
  const headers: (string | null)[] = [];
  try {
    Object.assign(config, { ledgerRuntimeSecret: "fixture", demo: false });
    globalThis.fetch = async (_url, init) => {
      headers.push(new Headers(init?.headers).get("x-beanpilot-tool-detail"));
      assert.doesNotMatch(String(init?.body), /tool_?detail/i);
      return new Response("data: [DONE]\n\n");
    };
    for (const input of [request, { ...request, selection: undefined }, { ...request, toolDetailVersion: undefined }]) {
      await dispatchChat(input).next();
    }
    Object.assign(config, { demo: true });
    await dispatchChat(request).next();
    assert.deepEqual(headers, ["1", null, null, null]);
  } finally {
    globalThis.fetch = fetch;
    Object.assign(config, { ledgerRuntimeSecret, demo });
  }
}
