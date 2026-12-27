import { createHash } from "node:crypto";
import type { DeploymentBinding } from "./standalone-runtime.js";

export const catalog = [
  { provider: "openai", model: "gpt-4o-mini", domain: "api.openai.com", name: "OpenAI" },
  { provider: "deepseek", model: "deepseek-flash", domain: "api.deepseek.com", name: "DeepSeek" },
];

export function modelBindingId(binding: DeploymentBinding): string {
  return createHash("sha256").update(JSON.stringify([
    binding.source_id, binding.branch, binding.config_version,
  ])).digest("hex");
}
