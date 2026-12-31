import { createHash } from "node:crypto";
import { config } from "../config.js";
import snapshot from "./model-catalog.snapshot.json" with { type: "json" };
import registry from "./model-providers.json" with { type: "json" };
import type { DeploymentBinding } from "./standalone-runtime.js";

// This registry is shared with the standalone TLS tunnel. A refresh of
// model IDs cannot add, replace or select a credential destination.
interface Preset { name: string; domain: string; base?: string; direct?: boolean }
const registryEntries: [string, Preset][] = Object.entries(registry.providers);
const routes = new Map(registryEntries);
const presets = registryEntries.map(([provider, { name, domain, direct }]) =>
  ({ provider, name, domain, direct: !!direct }));

export function completionPath(provider: string): string {
  return (routes.get(provider)?.base ?? "/v1") + "/chat/completions";
}

// Only these three hosts were reserved before the directory expansion.
// A configured host which now also has a preset must retain its old ID,
// /v1 route and independently sealed credential.
const originalHosts = new Map([
  ["openai", "api.openai.com"], ["deepseek", "api.deepseek.com"], ["mistral", "api.mistral.ai"],
]);

function compatibleId(domain: string) {
  return "compatible-" + createHash("sha256").update(domain).digest("hex").slice(0, 32);
}

// Keep old clients and sealed credentials valid only at their original
// /v1 addresses. A recipient ID identifies a route, never authorizes one.
export function providerDestination({ provider, domain }: { provider: string; domain: string }) {
  const path = completionPath(provider);
  const endpoint = `https://${domain}${path}`;
  const legacy = path === "/v1/chat/completions" && (originalHosts.get(provider) === domain
    || (provider.startsWith("compatible-") && provider === compatibleId(domain)));
  const recipientId = createHash("sha256").update(JSON.stringify([provider, endpoint])).digest("base64url");
  return { provider, endpoint, legacy, recipientId, binding: legacy ? domain : endpoint };
}

export function compatibleProviders(value = "") {
  if (!value) return [];
  const domains = [...new Set(value.split(",").map(host => host.trim().toLowerCase()))];
  if (domains.length > 16) throw new Error("Too many configured model hosts");
  return domains.map(domain => {
    if (domain.length > 253 || !/^[a-z]{2,63}$/.test(domain.split(".").at(-1)!)
      || !domain.includes(".") || domain.endsWith(".localhost")
      || !domain.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
      || [...originalHosts.values()].includes(domain)) throw new Error("Invalid configured model host");
    // A settings form opened before a host change cannot target its replacement.
    return { provider: compatibleId(domain), domain, name: domain };
  });
}

export const providers = [...presets, ...compatibleProviders(config.modelCompatDomains)];
const byId = new Map(providers.map(p => [p.provider, p]));

// Keep both original IDs available with an older Core during rolling upgrades.
export const legacyCatalog = [
  { ...byId.get("openai")!, model: "gpt-4o-mini" },
  { ...byId.get("deepseek")!, model: "deepseek-flash" },
];

// Build both wire representations once. Chat requests and guide checks
// should never allocate a copy of the complete suggestion directory.
const models: Record<string, string[]> = snapshot.models;
export const providerDirectory = providers.map(p => {
  const ids = new Set(models[p.provider]);
  for (const item of legacyCatalog) if (item.provider === p.provider) ids.add(item.model);
  return { ...p, recipient_id: providerDestination(p).recipientId, models: [...ids] };
});
export const catalog = providerDirectory.flatMap(({ models, recipient_id, ...p }) => models.map(model => ({ ...p, model })));

export function resolvePersonalModel({ provider, model }: { provider: string; model: string }, extended = true) {
  if (!extended) return legacyCatalog.find(row => row.provider === provider && row.model === model);
  const destination = byId.get(provider);
  if (!destination || model.length > 128 || model.endsWith(".env")
    || !model.split("/").every(part => /^[a-zA-Z0-9][a-zA-Z0-9._:+-]*$/.test(part))) return;
  return { ...destination, model };
}

export function modelBindingId(binding: DeploymentBinding): string {
  return createHash("sha256").update(JSON.stringify([
    binding.source_id, binding.branch, binding.config_version,
  ])).digest("hex");
}
