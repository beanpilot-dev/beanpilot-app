// Run offline with an api.json path, or use the pinned public source. A
// refresh only changes model suggestions. Endpoint proposals go to stdout
// and need separate review before they can become credential destinations.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import registry from "../src/services/model-providers.json" with { type: "json" };

const source = "https://models.dev/api.json";
const target = new URL("../src/services/model-catalog.snapshot.json", import.meta.url);
const compatible = "@ai-sdk/openai-compatible";
const stripSlash = value => value?.replace(/\/$/, "");
const endpoint = p => "https://" + p.domain + (p.base ?? "/v1");

// The public directory includes local servers, tenant-specific URLs, SDKs
// requiring other credentials, and OAuth subscriptions. None is a preset.
export function candidate(id, provider) {
  if (provider?.id !== id || !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(id)
    || id.startsWith("compatible-") || id === "github-copilot" || id === "builtin"
    || provider.npm !== compatible || typeof provider.api !== "string"
    || !Array.isArray(provider.env) || !provider.env.length
    || !provider.env.every(name => typeof name === "string" && /_(KEY|TOKEN)$/.test(name))
    || typeof provider.name !== "string" || !/^[\x20-\x7e]{1,80}$/.test(provider.name)) return;
  const match = /^https:\/\/([a-z0-9.-]+)((?:\/[a-zA-Z0-9_-]+)+)\/?$/.exec(provider.api);
  if (!match) return;
  const [, domain, base] = match;
  if (!publicName(domain)) return;
  const suggestion = { name: provider.name, domain, ...(base !== "/v1" && { base }) };
  if (modelIds(id, provider, suggestion).length) return suggestion;
}

export function publicName(domain) {
  return domain.length <= 253 && domain.includes(".")
    && /^[a-z]{2,63}$/.test(domain.split(".").at(-1))
    && !/(^|\.)(localhost|local|lan|internal|onion|invalid|test|example|example\.(org|com|net)|nip\.io|sslip\.io)$/.test(domain)
    && domain.split(".").every(label => !label.startsWith("xn--")
      && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

export function modelIds(id, provider, destination) {
  const values = Object.entries(provider.models ?? {});
  return values.filter(([key, m]) => {
    if (m?.id !== key || key.length > 128 || key.endsWith(".env")
      || !key.split("/").every(part => /^[a-zA-Z0-9][a-zA-Z0-9._:+-]*$/.test(part))
      || m.tool_call !== true || (m.status !== undefined && m.status !== "active")
      || !Array.isArray(m.modalities?.input) || !m.modalities.input.includes("text")
      || !Array.isArray(m.modalities?.output) || !m.modalities.output.includes("text")) return false;
    // Some individual models override a compatible provider with a different
    // wire protocol or endpoint. Never copy those routes into the snapshot.
    const wire = m.provider;
    if ((wire?.shape && wire.shape !== "completions")
      || (wire?.api && stripSlash(wire.api) !== endpoint(destination))
      || (wire?.npm && wire.npm !== compatible && !(wire.npm === "@ai-sdk/openai" && wire.shape === "completions"))) return false;
    // Models.dev can mark tool use without identifying the required API.
    // These direct routes need Responses. Gateways can translate protocols.
    if (id === "openai" && /(?:^|-)(?:pro|healthcare|codex|deep-research)(?:-|$)/.test(key)) return false;
    if (id === "xai" && key.includes("multi-agent")) return false;
    // Gemini 3/4 (including Helium) require signatures on tool turns that
    // the relay cannot replay. Moving aliases may point at those versions.
    if (id === "google" && /^gemini-(?:[34](?:[.-]|$)|helium(?:-|$)|.+-latest$)/.test(key)) return false;
    return true;
  }).map(([key]) => key).sort();
}

export function suggestions(data, providers) {
  const models = {};
  for (const [id, approved] of Object.entries(providers)) {
    const current = data[id];
    // SDK-specific sources use separately documented compatibility routes.
    // Review deleted providers and upstream destination changes explicitly.
    if (current?.id !== id || current.npm !== (approved.sdk ?? compatible)
      || (!approved.docs && stripSlash(current.api) !== endpoint(approved))) {
      throw new Error("Review provider metadata for " + id);
    }
    const ids = modelIds(id, current, approved);
    if (!ids.length || ids.length > 4096) throw new Error("Check Models.dev coverage for " + id);
    models[id] = ids;
  }
  return models;
}

async function load(file) {
  if (file) return readFile(file, "utf8");
  const response = await fetch(source, { redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error("Cannot fetch Models.dev");
  return response.text();
}

async function main(args) {
  const propose = args.includes("--candidates");
  const raw = await load(args.find(arg => arg !== "--candidates"));
  const data = JSON.parse(raw);
  if (propose) {
    for (const [id, p] of Object.entries(data).sort(([a], [b]) => a.localeCompare(b, "en"))) {
      if (Object.hasOwn(registry.providers, id)) continue;
      const proposed = candidate(id, p);
      if (proposed) console.log(JSON.stringify({ [id]: proposed }));
    }
    return;
  }
  const models = suggestions(data, registry.providers);
  const snapshot = {
    source, sha256: createHash("sha256").update(raw).digest("hex"),
    attribution: "Model IDs via Models.dev (MIT, copyright 2025 models.dev)",
    license: "https://github.com/anomalyco/models.dev/blob/dev/LICENSE",
    models,
  };
  await writeFile(target, JSON.stringify(snapshot, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
