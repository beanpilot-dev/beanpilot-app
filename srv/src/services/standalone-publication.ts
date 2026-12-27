import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { STANDALONE_TTL_MS } from "../lib/standalone-proposal-memory.js";
import { canonicalJson, type RuntimeDispatchInput, type RuntimeDispatchResult } from "./mcp-proposals.js";
import { standaloneRequest, type DeploymentBinding } from "./standalone-runtime.js";

const commit = z.string().regex(/^[0-9a-f]{40}$/);
const relativePath = z.string().min(1).refine(path => !/[:\\\x00-\x1f]/.test(path)
  && path.split("/").every(part => part && part !== "." && part !== ".."));
const reviewSchema = z.object({
  title: z.string(), owner: z.string(), branch: z.string(), base_head_sha: commit,
  operations: z.array(z.object({
    kind: z.string(), title: z.string().optional(), summary: z.string().optional(),
    diff: z.string().min(1), old_directive: z.string().optional(), new_directive: z.string().optional(),
    review_reason: z.string().optional(),
    warning: z.string().optional(), risk: z.string().optional(),
    current_balance: z.string().optional(), target_balance: z.string().optional(),
    adjustment: z.string().optional(), adjustment_account: z.string().optional(),
  })).min(1).max(25),
  diff: z.string().regex(/\S/),
  target_files: z.array(relativePath).min(1),
  validation: z.object({ status: z.literal("validated") }),
});

// Keep the original action intact for the runtime seal. Only the matching,
// projected display fields can reach the authenticated browser.
const previewSchema = z.object({
  status: z.literal("approval_required"), head_sha: commit, base_head_sha: commit,
  branch: z.string(), error: z.never().optional(),
  action: z.looseObject({
    action_type: z.literal("change_set"), schema_version: z.literal(1),
    runtime_seal: z.string().regex(/^hmac-sha256:[a-f0-9]{64}$/),
    digest: z.string().min(1), signature: z.string().min(1), expires_at: z.iso.datetime({ offset: true }),
    execution_spec: z.looseObject({
      runtime_binding: z.unknown(), mutation_plan: z.looseObject({ preconditions: z.array(z.unknown()).min(1) }),
    }),
    display: z.looseObject({ kind: z.literal("change_set_preview"), review: z.unknown() }),
  }),
  review: z.unknown(),
});

// Never pass through provider text, private paths or arbitrary error fields.
const inputFailure = z.object({
  status: z.literal("error"),
  error: z.object({
    code: z.enum(["CONCURRENT_REVISION", "INVALID_ARGUMENTS", "UNSUPPORTED_CHANGE", "VALIDATION_FAILED", "PREPARATION_FAILED"]),
    details: z.object({ operation_index: z.number().int().min(0).max(24).optional() }).optional(),
  }),
});

export async function prepareStandaloneLedger(
  userId: string, requestId: string, binding: DeploymentBinding, args: { operations: unknown[]; expected_head_sha?: string },
) {
  const response = await standaloneRequest(userId, requestId, "prepare_change_set", binding, args);
  const body: unknown = await response.json();
  const invalid = inputFailure.safeParse(body);
  if (response.status < 500 && invalid.success) return { invalid: invalid.data.error };
  if (!response.ok) return null;
  const parsed = previewSchema.safeParse(body);
  if (!parsed.success) return null;
  const { action, review, branch, head_sha: baseHeadSha, base_head_sha } = parsed.data;
  if ((args.expected_head_sha && args.expected_head_sha !== baseHeadSha) || baseHeadSha !== base_head_sha || branch !== binding.branch
    || !isDeepStrictEqual(action.display.review, review)
    || !isDeepStrictEqual(action.execution_spec.runtime_binding, {
      owner: userId, deployment: binding, base_head_sha, branch,
    })) return null;
  const display = reviewSchema.safeParse(review);
  if (!display.success || display.data.owner !== userId || display.data.branch !== branch
    || display.data.base_head_sha !== baseHeadSha || display.data.operations.length !== args.operations.length) return null;
  const expiresAt = new Date(Math.min(Date.parse(action.expires_at), Date.now() + STANDALONE_TTL_MS));
  return { action, review: display.data, baseHeadSha, expiresAt };
}

const receiptSchema = z.object({
  status: z.literal("ok"), error: z.never().optional(),
  receipt: z.object({
    status: z.literal("published"), commit_sha: commit, branch: z.string(), operation_id: z.string(),
  }),
});
const failureSchema = z.object({
  status: z.literal("error"), receipt: z.never().optional(),
  error: z.object({ code: z.string() }),
});

// Only explicit, pre-publication failures are safe to classify as failed.
// Timeouts, lost responses and unrecognized replies require reconciliation.
export function standaloneFailure(code: string): string | undefined {
  switch (code) {
    case "CONCURRENT_REVISION": case "PUBLICATION_CONFLICT": return "HEAD_CONFLICT";
    case "PUSH_REJECTED": case "LOCAL_COMMIT_FAILED": return code;
    case "INVALID_SEALED_ACTION": case "PROPOSAL_INTEGRITY_FAILED": return "PREVIEW_REQUIRED";
    case "BINDING_MISMATCH": case "PROPOSAL_BINDING_MISMATCH": return "PROPOSAL_REVOKED";
    // The standalone runtime only reports these while opening the snapshot.
    // Loss of transport during a push uses PUBLICATION_UNCONFIRMED instead.
    case "REPO_AUTH_FAILED": case "REPO_UNREACHABLE": return code;
    case "LAYOUT_INVALID": case "LEDGER_INVALID": case "LEDGER_SETUP_REQUIRED": case "PLUGIN_REJECTED":
    case "VALIDATION_FAILED":
    case "BRANCH_UNAVAILABLE": case "RUNTIME_BUSY": return code;
  }
}

export function chatPreview(action: Record<string, unknown>, binding: DeploymentBinding, owner: string) {
  const value = previewSchema.shape.action.parse(action);
  const review = reviewSchema.parse(value.display.review);
  const base = review.base_head_sha;
  if (review.owner !== owner || review.branch !== binding.branch || value.display.diff !== review.diff
    || !isDeepStrictEqual(value.execution_spec.runtime_binding,
      { owner, branch: binding.branch, deployment: binding, base_head_sha: base })) {
    throw new Error("Review binding mismatch");
  }
  return { base, digest: "sha256:" + createHash("sha256").update(canonicalJson(action, true)).digest("hex"),
    expiresAt: new Date(Math.min(Date.parse(value.expires_at), Date.now() + STANDALONE_TTL_MS)) };
}

export async function publishStandaloneLedger(input: RuntimeDispatchInput): Promise<RuntimeDispatchResult> {
  const { envelope, approval, operationId } = input;
  const binding = { source_id: envelope.repository_id, branch: envelope.branch, config_version: envelope.config_revision };
  return publishSealedAction(binding, operationId, approval.requestId, envelope);
}

export async function publishSealedAction(binding: DeploymentBinding, operationId: string, requestId: string,
  envelope: Pick<RuntimeDispatchInput["envelope"], "owner_user_id" | "branch" | "base_head_sha" | "payload_digest" | "canonical_action">,
): Promise<RuntimeDispatchResult> {
  const { owner_user_id, branch, base_head_sha, payload_digest, canonical_action } = envelope;
  const response = await standaloneRequest(owner_user_id, requestId, "apply_sealed_plan", binding, {}, {
    execution_id: operationId, expected_head_sha: base_head_sha,
    sealed_action: { owner_user_id, branch, base_head_sha, payload_digest, canonical_action },
  });
  const body: unknown = await response.json();
  const success = receiptSchema.safeParse(body);
  if (response.ok && success.success) {
    const { receipt } = success.data;
    if (receipt.branch === branch && receipt.operation_id === operationId && receipt.commit_sha !== base_head_sha) {
      return { outcome: "succeeded", receipt };
    }
  }
  const failure = failureSchema.safeParse(body);
  if (failure.success && response.status < 500 && standaloneFailure(failure.data.error.code)) {
    return { outcome: "failed", code: failure.data.error.code };
  }
  return { outcome: "unknown" };
}
