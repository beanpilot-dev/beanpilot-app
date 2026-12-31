import { disableManagement, standaloneAccess } from "../db/ledger-access.js";
import { approvedVersion } from "./ledger-access.js";
import { randomUUID } from "node:crypto";
import { readOperations, type McpReadOperation } from "./ledger-tool-contract.js";
import { z } from "zod";
import { projectGuide, type GuideInfo } from "./ledger-guide-contract.js";
import { config } from "../config.js";

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export const bindingSchema = z.strictObject({
  source_id: digest,
  branch: z.string().min(1).max(255).regex(/^[^\s\x00-\x1f\x7f:\\]+$/),
  config_version: digest,
});
export type DeploymentBinding = z.infer<typeof bindingSchema>;

export const readScopes = ["ledger:read"];
export const proposalScopes = ["ledger:read", "ledger:propose"];

export function validLedgerScopes(scopes: string[]): boolean {
  return scopes[0] === "ledger:read" && (scopes.length === 1
    || (scopes.length === 2 && scopes[1] === "ledger:propose"));
}

export function standaloneTools(operations: McpReadOperation[], proposals: boolean, guide?: GuideInfo): string[] {
  const tools: string[] = [...operations];
  if (proposals) tools.push("prepare_change_set", "proposal_get", "operation_get");
  if (proposals && guide) tools.push("prepare_guide_change");
  return tools;
}

const commit = z.string().regex(/^[0-9a-f]{40}$/);
const sourceSchema = z.object({
  kind: z.enum(["local", "ssh"]), entry_path: z.string().min(1).max(300),
  sidecar_write_dir: z.string().max(300).nullable(), write_access: z.enum(["read", "unknown"]),
});
const responseSchema = z.object({
  status: z.enum(["ok", "error"]),
  source: sourceSchema.optional(),
  binding: bindingSchema.optional(),
  preflight: z.object({ status: z.string() }).optional(),
  error: z.object({ code: z.string() }).optional(),
  capabilities: z.array(z.string()).optional(),
  guide: z.unknown().optional(),
  review_diff: z.boolean().optional(),
  branch: z.string().optional(),
  head_sha: commit.optional(),
});

type StandaloneStatus = "ready" | "branch_unavailable" | "layout_invalid" | "sidecar_missing"
  | "ledger_invalid" | "binding_changed" | "runtime_unavailable";

interface StandaloneCheck {
  status: StandaloneStatus;
  binding?: DeploymentBinding;
  operations?: McpReadOperation[];
  proposals?: boolean;
  guide?: GuideInfo;
  headSha?: string;
  source?: z.infer<typeof sourceSchema>;
  validation?: string;
  managementId?: string | null;
}

export function sameBinding(left: DeploymentBinding, right: DeploymentBinding): boolean {
  return left.source_id === right.source_id && left.branch === right.branch
    && left.config_version === right.config_version;
}

export async function standaloneRequest(
  userId: string, requestId: string, operation: McpReadOperation | "preflight" | "identify_binding" | "prepare_change_set" | "prepare_guide_change" | "apply_sealed_plan",
  binding?: DeploymentBinding, args?: Record<string, unknown>,
  approved?: { execution_id: string; expected_head_sha: string; sealed_action: Record<string, unknown> },
): Promise<Response> {
  if (!config.standalone || !config.ledgerRuntimeSecret) throw new Error("Standalone runtime unavailable");
  if ((operation === "apply_sealed_plan") !== Boolean(approved)) throw new Error("Invalid standalone operation");
  const access = binding && await standaloneAccess(userId, binding);
  if (binding && !access) throw new Error("Binding changed");
  const managementId = access?.managementId ?? null;
  if (approved && (!managementId || approvedVersion(approved.sealed_action.canonical_action) !== managementId)) {
    return Response.json({ status: "error", error: { code: "PROPOSAL_REVOKED" } }, { status: 409 });
  }
  if (!managementId && ["ledger_simulate", "prepare_change_set", "prepare_guide_change"].includes(operation)) {
    throw new Error("Write access disabled");
  }
  const response = await fetch(`${config.agentCoreUrl.replace(/\/$/, "")}/ledger/v1/execute`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(approved || operation === "ledger_simulate" || operation === "prepare_change_set" ? 110_000 : 30_000),
    headers: {
      "Content-Type": "application/json",
      "X-Agent-Core-Secret": config.ledgerRuntimeSecret,
      "X-Request-Id": requestId,
    },
    body: JSON.stringify({
      protocol_version: "ledger.v1", execution_id: approved?.execution_id ?? randomUUID(), request_id: requestId,
      user_id: userId, operation, binding, management_id: managementId, arguments: args,
      sealed_action: approved?.sealed_action, expected_head_sha: approved?.expected_head_sha,
    }),
  });
  // This is the common path for MCP, Guide and workspace checks. Retire
  // only the exact grant that was sent. A late reply cannot revoke a newer one.
  if (access?.managementId && (operation === "preflight" || operation === "apply_sealed_plan"
    || operation === "prepare_change_set" || operation === "prepare_guide_change" || operation === "ledger_simulate")) {
    const inspected = responseSchema.safeParse(await response.clone().json().catch(() => undefined));
    if (inspected.success && (inspected.data.error?.code === "WRITE_DISABLED"
      || (inspected.data.source?.write_access === "read" && inspected.data.binding
        && binding && sameBinding(binding, inspected.data.binding)))) {
      await disableManagement(access);
    }
  }
  return response;
}

// Only the local owner command may discover a binding. Browser checks always
// assert the complete saved tuple, even if the previous check failed.
async function checkRuntime(
  userId: string,
  requestId: string,
  expected?: DeploymentBinding,
): Promise<StandaloneCheck> {
  const unavailable = { status: "runtime_unavailable" } as const;
  try {
    const response = await standaloneRequest(userId, requestId, expected ? "preflight" : "identify_binding", expected);
    const result = responseSchema.safeParse(await response.json());
    if (!result.success) return unavailable;
    const { status, binding, preflight, error, capabilities, branch } = result.data;
    if (error?.code === "BINDING_MISMATCH" || (expected && binding && !sameBinding(binding, expected))
      || (branch !== undefined && binding && branch !== binding.branch)) {
      return { status: "binding_changed" };
    }
    if (!response.ok) return unavailable;
    if (status === "error") {
      switch (error?.code) {
        case "BRANCH_UNAVAILABLE": return { status: "branch_unavailable", binding };
        case "LAYOUT_INVALID": return { status: "layout_invalid", binding };
        case "LEDGER_SETUP_REQUIRED": return { status: "sidecar_missing", binding };
        case "LEDGER_INVALID": return { status: "ledger_invalid", binding };
        case "PLUGIN_REJECTED": return { status: "ledger_invalid" };
        default: return unavailable;
      }
    }
    if (!binding || error || !preflight || !["CLEAN", "BALANCE_ERRORS", "UNCHECKED"].includes(preflight.status)
      || !capabilities?.includes("preflight") || !capabilities.includes("ledger_status")) return unavailable;
    const grant = expected && await standaloneAccess(userId, expected);
    if (expected && !grant) return { status: "binding_changed" };
    const managementId = result.data.source?.write_access === "read" ? null : grant?.managementId ?? null;
    return {
      source: result.data.source, validation: preflight.status, managementId,
      status: "ready", binding, headSha: result.data.head_sha, guide: managementId && preflight.status === "CLEAN" && capabilities.includes("prepare_guide_change")
        ? projectGuide(result.data.guide) : undefined,
      operations: readOperations.filter(operation => capabilities.includes(operation) && (operation !== "ledger_simulate" || !!managementId)),
      proposals: !!managementId && preflight.status !== "UNCHECKED" && result.data.review_diff === true && capabilities.includes("prepare_change_set")
        && capabilities.includes("apply_sealed_plan"),
    };
  } catch {
    return unavailable;
  }
}

export function identifyStandaloneBinding(userId: string): Promise<StandaloneCheck> {
  return checkRuntime(userId, randomUUID());
}

export async function inspectStandaloneLedger(userId: string, requestId: string, binding: DeploymentBinding) {
  const check = await checkRuntime(userId, requestId, binding);
  if (check.status !== "ready") return { status: check.status } as const;
  if (!check.operations || !check.headSha) return { status: "runtime_unavailable" } as const;
  return { status: "ready", source: check.source, validation: check.validation, managementId: check.managementId ?? null, operations: check.operations, proposals: check.proposals === true, headSha: check.headSha, guide: check.guide } as const;
}

export async function checkStandaloneWorkspace(
  userId: string,
  requestId: string,
  binding: DeploymentBinding,
): Promise<StandaloneStatus> {
  return (await checkRuntime(userId, requestId, binding)).status;
}
