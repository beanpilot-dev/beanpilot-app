import { z } from "zod";
import { config } from "../config.js";
import { approvedVersion, runtimeLedger } from "./ledger-access.js";
import { invalidateExecutionToken } from "./github.js";
import type { ResolvedMcpConnection } from "./mcp-connections.js";
import type { RuntimeDispatchInput, RuntimeDispatchResult } from "./mcp-proposals.js";
import { standaloneRequest, type DeploymentBinding } from "./standalone-runtime.js";

type HostedTarget = Pick<ResolvedMcpConnection, "repo" | "ledger">;
const commit = z.string().regex(/^[0-9a-f]{40}$/);
const receiptSchema = z.object({
  status: z.literal("ok"), error: z.never().optional(),
  publication_outcome: z.never().optional(), failure_code: z.never().optional(),
  receipt: z.object({
    status: z.literal("published"), commit_sha: commit, branch: z.string(), operation_id: z.string(),
    error: z.never().optional(), failure_code: z.never().optional(), publication_outcome: z.never().optional(),
  }),
});
const failureSchema = z.object({
  status: z.literal("error"), receipt: z.never().optional(),
  publication_outcome: z.literal("not_published").optional(),
  error: z.object({ code: z.string() }),
});

// Only explicit, pre-publication failures are safe to classify as failed.
// Timeouts, lost responses and unrecognized replies require reconciliation.
export function publicationFailure(code: string): string | undefined {
  switch (code) {
    case "CONCURRENT_REVISION": case "PUBLICATION_CONFLICT": return "HEAD_CONFLICT";
    case "PUSH_REJECTED": case "LOCAL_COMMIT_FAILED": return code;
    case "INVALID_SEALED_ACTION": case "PROPOSAL_INTEGRITY_FAILED": return "PREVIEW_REQUIRED";
    case "WRITE_DISABLED": case "BINDING_MISMATCH": case "PROPOSAL_BINDING_MISMATCH": return "PROPOSAL_REVOKED";
    // The runtime only reports these while opening the snapshot.
    // Loss of transport during a push uses PUBLICATION_UNCONFIRMED instead.
    case "REPO_AUTH_FAILED": case "REPO_UNREACHABLE": return code;
    case "LAYOUT_INVALID": case "LEDGER_INVALID": case "LEDGER_SETUP_REQUIRED": case "PLUGIN_REJECTED":
    case "VALIDATION_FAILED":
    case "PROPOSAL_REVOKED": case "RUNTIME_UNAVAILABLE":
    case "BRANCH_UNAVAILABLE": case "RUNTIME_BUSY": return code;
  }
}

export function publicationResult(
  response: Pick<Response, "status" | "ok">, body: unknown, operationId: string, branch: string, base_head_sha: string,
): RuntimeDispatchResult {
  const success = receiptSchema.safeParse(body);
  if (response.ok && success.success) {
    const { receipt } = success.data;
    if (receipt.branch === branch && receipt.operation_id === operationId && receipt.commit_sha !== base_head_sha) {
      return { outcome: "succeeded", receipt };
    }
  }
  const failure = failureSchema.safeParse(body);
  if (failure.success && response.status < 500 && publicationFailure(failure.data.error.code)) {
    return { outcome: "failed", code: failure.data.error.code };
  }
  return { outcome: "unknown" };
}

export async function publishLedger(input: RuntimeDispatchInput, hosted?: HostedTarget): Promise<RuntimeDispatchResult> {
  const { envelope, approval, operationId } = input;
  const binding = { source_id: envelope.repository_id, branch: envelope.branch, config_version: envelope.config_revision };
  return publishSealedAction(binding, operationId, approval.requestId, envelope, hosted);
}

export async function publishSealedAction(
  binding: DeploymentBinding, operationId: string, requestId: string,
  envelope: Pick<RuntimeDispatchInput["envelope"], "owner_user_id" | "branch" | "base_head_sha" | "payload_digest" | "canonical_action">,
  hosted?: HostedTarget,
): Promise<RuntimeDispatchResult> {
  if (!config.ledgerRuntimeSecret || config.demo || config.standalone === Boolean(hosted)) {
    return { outcome: "failed", code: "RUNTIME_UNAVAILABLE" };
  }
  const { owner_user_id, branch, base_head_sha, payload_digest, canonical_action } = envelope;
  const approved = {
    execution_id: operationId, expected_head_sha: base_head_sha,
    sealed_action: { owner_user_id, branch, base_head_sha, payload_digest, canonical_action },
  };
  try {
    let response: Response;
    if (hosted) {
      if (!hosted.ledger.management_id || approvedVersion(canonical_action) !== hosted.ledger.management_id) {
        return { outcome: "failed", code: "PROPOSAL_REVOKED" };
      }
      response = await fetch(config.agentCoreUrl.replace(/\/$/, "") + "/ledger/v1/execute", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(110_000),
        headers: {
          "Content-Type": "application/json", "X-Agent-Core-Secret": config.ledgerRuntimeSecret,
          "X-Request-Id": requestId,
        },
        body: JSON.stringify({
          protocol_version: "ledger.v1", operation: "apply_sealed_plan", ...approved,
          user_id: owner_user_id, request_id: requestId, branch, repo: hosted.repo,
          ledger: runtimeLedger(hosted.ledger), arguments: {},
        }),
      });
    } else {
      response = await standaloneRequest(owner_user_id, requestId, "apply_sealed_plan", binding, {}, approved);
    }
    const result = publicationResult(response, await response.json(), operationId, branch, base_head_sha);
    if (hosted && result.outcome === "failed" && result.code === "REPO_AUTH_FAILED") {
      invalidateExecutionToken(hosted.repo.token);
    }
    return result;
  } catch {
    // The branch may have advanced even if the caller lost the receipt.
    return { outcome: "unknown" };
  }
}
