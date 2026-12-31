import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { previewSchema, reviewSchema } from "./ledger-tool-contract.js";
import { STANDALONE_TTL_MS } from "../lib/standalone-proposal-memory.js";
import { canonicalJson } from "./mcp-proposals.js";
import { type DeploymentBinding } from "./standalone-runtime.js";

export function chatPreview(action: Record<string, unknown>, binding: DeploymentBinding, owner: string, managementId?: string | null) {
  const value = previewSchema.shape.action.parse(action);
  const review = reviewSchema.parse(value.display.review);
  const base = review.base_head_sha;
  if (!managementId || !value.runtime_seal || review.owner !== owner || review.branch !== binding.branch || value.display.diff !== review.diff
    || !isDeepStrictEqual(value.execution_spec.runtime_binding,
      { owner, management_id: managementId, branch: binding.branch, deployment: binding, base_head_sha: base })) {
    throw new Error("Review binding mismatch");
  }
  return { base, digest: "sha256:" + createHash("sha256").update(canonicalJson(action, true)).digest("hex"),
    expiresAt: new Date(Math.min(Date.parse(value.expires_at), Date.now() + STANDALONE_TTL_MS)) };
}
