// Real hosted routes and Core, with the loopback model and disposable Git origin.
import { ok } from "node:assert/strict";
import { readFile } from "node:fs/promises";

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
  const response = await api("/chat", chat, 25000, headers);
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
