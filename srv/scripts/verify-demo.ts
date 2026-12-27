import assert from "node:assert/strict";

const origin = process.env.DEMO_TEST_ORIGIN ?? "http://127.0.0.1:5296";
if (!["localhost", "127.0.0.1"].includes(new URL(origin).hostname)) throw Error("Local checks only");
const api = process.env.DEMO_TEST_API ?? origin + "/demo/api";
if (!["localhost", "127.0.0.1"].includes(new URL(api).hostname)) throw Error("Local API only");

async function call(path: string, expected = 200, guest = "", body?: object) {
  const res = await fetch(api + path, {
    method: body ? "POST" : "GET",
    redirect: "error",
    headers: { Origin: origin, "Content-Type": "application/json", "X-Demo-Session": guest },
    body: body ? JSON.stringify(body) : undefined,
  });
  assert.equal(res.status, expected, "Unexpected status " + res.status + " for " + path.split("/")[1]);
  assert(!res.headers.get("set-cookie"));
  return res.json();
}

async function visit() {
  const { guest, conversationId } = await call("/demo/session", 200, "", { locale: "zh" });
  const path = "/conversations/" + conversationId;
  const read = (suffix: string) => call(path + suffix, 200, guest);
  const result = await read("/history");
  assert(result.messages.length >= 4 && result.pending_actions.length === 1);
  const id = result.pending_actions[0].id;
  const stats = async () => {
    const data = await read("/stats");
    assert(data.spending?.length || data.rows?.length, "Expected non-empty seeded trip statistics");
    return JSON.stringify(data.spending ?? data.rows);
  };
  return { guest, path, id, stats, read };
}

const shell = await fetch(origin + "/demo/");
assert.equal(shell.status, 200);
assert.match(shell.headers.get("cache-control") ?? "", /no-store/);
const html = await shell.text();
assert(html.includes('data-mode="guest"') && html.includes('src="/demo/assets/'));
const invalidOrigin = await fetch(api + "/demo/session", {
  method: "POST", headers: { Origin: "https://example.invalid" }, redirect: "error",
});
assert.equal(invalidOrigin.status, 403);
const a = await visit();
const flags = await call("/app/feature-flags", 200, a.guest);
assert.equal(flags.showContextInspector, true);
assert.equal(flags.enableChatAttachments, false);
const b = await visit();
assert(a.guest !== b.guest && a.id !== b.id);
if (!(await call("/health")).model) {
  await call("/chat", 503, a.guest, { message: "test" });
}
const initial = await a.stats();
assert(initial === (await b.stats()));
await call(a.path + "/history", 404, b.guest);
await call(a.path + "/history", 401);
await call("/conversations/not-an-id/history", 404, a.guest);
await call("/upload", 404, a.guest, {});
await call("/github/connect", 404, a.guest);
await call("/auth/sign-up/email", 404, a.guest, {});
await call("/mcp/connections", 404, a.guest, {});
await call("/admin/users", 404, a.guest);
const confirm = "/pending-actions/" + a.id + "/confirm";
await call(confirm, 404, b.guest, { idempotency_key: "foreign" });
const approve = () => call(confirm, 200, a.guest, { idempotency_key: "demo-test" });
await approve();
const updated = await a.stats();
assert(
  initial.includes("2460") && updated.includes("3260"),
  "Expected trip totals before and after approval",
);
assert(updated !== initial, "Approval must change subsequent reports");
assert((await a.read("/history")).pending_actions.length === 0);
await approve();
assert((await a.stats()) === updated, "Replay must not duplicate");
await call("/pending-actions/" + b.id + "/discard", 200, b.guest, { idempotency_key: "discard" });
assert((await b.stats()) === initial, "Discard must preserve the second user's ledger");
// Explicit opt-in only for a local scripted model. No live model checks by default.
if (process.env.DEMO_TEST_FIXTURE === "1") {
  assert.equal((await call("/health")).model, true);
  const chat = () => fetch(api + "/chat", {
    method: "POST", redirect: "error",
    headers: { Origin: origin, "Content-Type": "application/json", "X-Demo-Session": a.guest },
    body: JSON.stringify({
      message: "fixture-guest", context_id: a.path.split("/").at(-1),
      client_request_id: crypto.randomUUID(), history_mode: "incremental",
    }),
  });
  await call("/chat", 400, a.guest, { message: "fixture", file_paths: ["file"] });
  for (let turn = 0; turn < 12; turn++) {
    const response = await chat();
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    const stream = await response.text();
    assert(stream.includes("Ready.") && stream.includes("[DONE]"), "Missing fixture response");
  }
  assert.equal((await chat()).status, 429);
}
await call("/demo/end", 200, a.guest, {});
await call(a.path + "/history", 401, a.guest);
const c = await visit();
assert((await c.stats()) === initial);
for (const visitor of [b, c]) await call("/demo/end", 200, visitor.guest, {});
console.log("Demo guest isolation, replay, rejection, readback and reset passed.");
