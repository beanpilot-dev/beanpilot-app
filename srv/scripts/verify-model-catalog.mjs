// Offline checks for the reviewed recipients, committed suggestions and
// future Models.dev refreshes. Never contact provider hosts in this test.
import assert from "node:assert/strict";
import registry from "../src/services/model-providers.json" with { type: "json" };
import snapshot from "../src/services/model-catalog.snapshot.json" with { type: "json" };
import { candidate, modelIds, publicName, suggestions } from "./refresh-model-catalog.mjs";

const entries = Object.entries(registry.providers);
assert.deepEqual(Object.keys(snapshot.models), Object.keys(registry.providers));
assert.match(snapshot.sha256, /^[0-9a-f]{64}$/);
assert.match(registry.license, /Copyright \(c\) 2025 models\.dev/);
// Old clients omit recipient_id on these three fixed routes.
for (const [provider, domain] of Object.entries({
  openai: "api.openai.com", deepseek: "api.deepseek.com", mistral: "api.mistral.ai",
})) {
  assert.equal(registry.providers[provider].domain, domain);
  assert.equal(registry.providers[provider].base ?? "/v1", "/v1");
}
const names = new Set();
let total = 0;
for (const [id, p] of entries) {
  assert.match(id, /^[a-z0-9][a-z0-9.-]{0,63}$/);
  assert(!id.startsWith("compatible-") && id !== "builtin");
  assert.match(p.name, /^[\x20-\x7e]{1,80}$/);
  assert(!names.has(p.name.toLowerCase()), "Duplicate provider name");
  names.add(p.name.toLowerCase());
  assert(publicName(p.domain), "Unexpected provider host");
  assert.match(p.base ?? "/v1", /^(?:\/[a-zA-Z0-9_-]+)+$/);
  if (p.sdk) assert.match(p.docs, /^https:\/\//);
  const models = snapshot.models[id];
  assert(models.length && models.length === new Set(models).size);
  for (const model of models) {
    assert(model.length <= 128 && !model.endsWith(".env"));
    assert(model.split("/").every(part => /^[a-zA-Z0-9][a-zA-Z0-9._:+-]*$/.test(part)));
  }
  total += models.length;
}

const model = { id: "valid", tool_call: true, modalities: { input: ["text"], output: ["text"] } };
const sample = { id: "lab", name: "Lab", env: ["LAB_API_KEY"], npm: "@ai-sdk/openai-compatible",
  api: "https://api.openai.com/compat/v1", models: { valid: model } };
const approved = candidate("lab", sample);
assert.deepEqual(approved, { name: "Lab", domain: "api.openai.com", base: "/compat/v1" });
for (const api of ["http://host.com/v1", "https://localhost/v1", "https://server.lan/v1", "https://192.168.1.1/v1",
  "https://user@host.com/v1", "https://host.com:8080/v1", "https://host.invalid/v1", "https://host.example.com/v1",
  "https://127.0.0.1.nip.io/v1", "https://${TOKEN}.host.com/v1", "https://host.com/../v1", "https://host.com/v1?a",
  "https://host.com/v1#foo", "https://host.com/%2e%2e/v1"]) {
  assert.equal(candidate("lab", { ...sample, api }), undefined);
}
assert.equal(candidate("github-copilot", { ...sample, id: "github-copilot" }), undefined);
assert.equal(candidate("lab", { ...sample, npm: "@ai-sdk/anthropic" }), undefined);
assert.equal(candidate("lab", { ...sample, env: ["ACCOUNT_ID", "API_TOKEN"] }), undefined);
for (const patch of [
  { status: "deprecated" }, { tool_call: false }, { id: "other" }, { modalities: { input: ["audio"], output: ["text"] } },
  { modalities: { input: ["text"], output: ["audio"] } },
  { provider: { api: "https://other.invalid/v1" } }, { provider: { npm: "@ai-sdk/google" } },
  { provider: { shape: "responses" } },
]) {
  assert.deepEqual(modelIds("lab", { models: { valid: { ...model, ...patch } } }, approved), []);
}

// A new compatible model must survive a refresh without editing a version list.
// The same name at a gateway can have a different protocol from the direct API.
function fixtureIds(provider, ids) {
  const models = Object.fromEntries(ids.map(id => [id, { ...model, id }]));
  return modelIds(provider, { models }, registry.providers[provider] ?? approved);
}
const chatModels = ["gpt-5.6-sol", "gpt-6.3-astra", "new-chat-model"];
const responsesModels = ["gpt-5.4-pro", "gpt-5.5-pro-2026-04-23", "gpt-6.3-astra-healthcare",
  "gpt-5.3-codex", "o3-deep-research"];
assert.deepEqual(fixtureIds("openai", [...responsesModels, ...chatModels]), chatModels);
assert.deepEqual(fixtureIds("lab", responsesModels), [...responsesModels].sort());
assert.deepEqual(fixtureIds("google", ["gemini-2.5-flash-lite", "gemini-3.8-flash", "gemini-4-neon",
  "gemini-helium", "gemini-pro-latest", "gemma-4-31b-it"]), ["gemini-2.5-flash-lite", "gemma-4-31b-it"]);
assert.deepEqual(fixtureIds("xai", ["grok-4.20-multi-agent-0309", "grok-4.7"]), ["grok-4.7"]);
assert(snapshot.models.openai.includes("gpt-6.3-astra"));
assert(snapshot.models.google.includes("gemma-4-31b-it"));
for (const provider of ["openai", "google", "xai"]) {
  const ids = snapshot.models[provider];
  assert.deepEqual(fixtureIds(provider, ids), ids);
}

// Neither a previously unseen host nor an existing source changing recipient
// can be added by a model-only refresh.
assert.deepEqual(suggestions({ lab: sample, extra: { ...sample, id: "extra" } }, { lab: approved }), { lab: ["valid"] });
assert.throws(() => suggestions({ lab: { ...sample, api: "https://changed.invalid/v1" } }, { lab: approved }));
assert.throws(() => suggestions({}, { lab: approved }));
assert.throws(() => suggestions({ lab: { ...sample, models: {} } }, { lab: approved }));
console.log("Reviewed provider catalog passed", { providers: entries.length, suggestions: total });
