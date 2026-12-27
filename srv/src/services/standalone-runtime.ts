import { randomUUID } from "node:crypto";
import { z } from "zod";
import { projectGuide, type GuideInfo } from "./ledger-guide-contract.js";
import { config } from "../config.js";

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const bindingSchema = z.strictObject({
  source_id: digest,
  branch: z.string().min(1).max(255).regex(/^[^\s\x00-\x1f\x7f:\\]+$/),
  config_version: digest,
});
export type DeploymentBinding = z.infer<typeof bindingSchema>;

// The MCP surface never exposes the private publication operation.
export const mcpReadTools = {
  preflight: "ledger_status",
  search_accounts: "ledger_accounts",
  search_transactions: "ledger_transactions",
  get_transaction: "ledger_transaction_get",
  run_report: "ledger_report",
} as const;
export type McpReadOperation = keyof typeof mcpReadTools;
const readOperations = Object.keys(mcpReadTools) as McpReadOperation[];
export const readScopes = ["ledger:read"];
export const proposalScopes = ["ledger:read", "ledger:propose"];

export function validStandaloneScopes(scopes: string[]): boolean {
  return scopes[0] === "ledger:read" && (scopes.length === 1
    || (scopes.length === 2 && scopes[1] === "ledger:propose"));
}

export function standaloneTools(operations: McpReadOperation[], proposals: boolean, guide?: GuideInfo): string[] {
  const tools: string[] = operations.map(op => mcpReadTools[op]);
  if (proposals) tools.push("prepare_change_set", "proposal_get", "operation_get");
  if (proposals && guide) tools.push("prepare_guide_change");
  return tools;
}

const commit = z.string().regex(/^[0-9a-f]{40}$/);
const responseSchema = z.object({
  status: z.enum(["ok", "error"]),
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
}

export function sameBinding(left: DeploymentBinding, right: DeploymentBinding): boolean {
  return left.source_id === right.source_id && left.branch === right.branch
    && left.config_version === right.config_version;
}

export async function standaloneRequest(
  userId: string, requestId: string, operation: McpReadOperation | "identify_binding" | "prepare_change_set" | "prepare_guide_change" | "apply_sealed_plan",
  binding?: DeploymentBinding, args?: Record<string, unknown>,
  approved?: { execution_id: string; expected_head_sha: string; sealed_action: Record<string, unknown> },
): Promise<Response> {
  if (!config.standalone || !config.ledgerRuntimeSecret) throw new Error("Standalone runtime unavailable");
  if ((operation === "apply_sealed_plan") !== Boolean(approved)) throw new Error("Invalid standalone operation");
  return fetch(`${config.agentCoreUrl.replace(/\/$/, "")}/ledger/v1/execute`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(approved ? 110_000 : 30_000),
    headers: {
      "Content-Type": "application/json",
      "X-Agent-Core-Secret": config.ledgerRuntimeSecret,
      "X-Request-Id": requestId,
    },
    body: JSON.stringify({
      protocol_version: "ledger.v1", execution_id: approved?.execution_id ?? randomUUID(), request_id: requestId,
      user_id: userId, operation, binding, arguments: args,
      sealed_action: approved?.sealed_action, expected_head_sha: approved?.expected_head_sha,
    }),
  });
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
    if (!binding || error || preflight?.status !== "CLEAN" || !capabilities?.includes("preflight")) return unavailable;
    return {
      status: "ready", binding, headSha: result.data.head_sha, guide: projectGuide(result.data.guide),
      operations: readOperations.filter(operation => capabilities.includes(operation)),
      proposals: result.data.review_diff === true && capabilities.includes("prepare_change_set")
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
  return { status: "ready", operations: check.operations, proposals: check.proposals === true, headSha: check.headSha, guide: check.guide } as const;
}

const readSchema = z.object({
  status: z.literal("ok"), head_sha: commit, branch: z.string(), binding: bindingSchema.optional(),
  error: z.never().optional(),
});

// Project ledger.v1 results at every object boundary. QueryResult carries
// fields used by other private operations and is not itself a public DTO.
const maxRows = 100;
const limit = z.number().int().min(1).max(maxRows);
const page = {
  count: z.number().int().min(0).max(maxRows), total: z.number().int().nonnegative(),
  truncated: z.boolean().optional(), // account_activity supplies count and total only
};
const query = z.object({
  ...page, status: z.literal("SUCCESS"), error: z.null().optional(),
  truncated: z.boolean(), omitted: z.number().int().nonnegative(),
});
const candidate = z.object({
  account_name: z.string(), match_basis: z.string(), status: z.enum(["open", "closed"]),
  open_date: z.iso.date().nullable(), close_date: z.iso.date().nullable(),
  declared_currencies: z.array(z.string()), has_postings: z.boolean(),
  display_name: z.string().nullable(), within_conversation_scope: z.boolean(),
});
const summary = z.object({
  transaction_ref: z.string().min(1), date: z.iso.date(), payee: z.string().nullable(),
  narration: z.string().nullable(), postings: z.array(z.object({ account: z.string(), amount: z.string() })),
});
const units = z.object({ number: z.string(), currency: z.string() });
// The exact directive preserves owner-authored metadata. Do not copy
// unrestricted metadata dictionaries from the runtime into structured fields.
const detail = summary.omit({ date: true }).extend({
  directive: z.string(), revision_fingerprint: digest, tags: z.array(z.string()), links: z.array(z.string()),
  source_path: z.string().min(1).refine(path => !/[:\\\x00-\x1f]/.test(path)
    && path.split("/").every(part => part && part !== "." && part !== "..")),
  source_start_line: z.number().int().positive(), source_end_line: z.number().int().positive(),
  postings: z.array(z.object({
    account: z.string(), units: units.optional(), flag: z.string().optional(), price: z.string().optional(),
    cost: z.string().optional(), cost_basis: units.extend({ date: z.iso.date().optional(), label: z.string().optional() }).optional(),
  })),
});
const report = readSchema.extend(page);
const readResponses = {
  search_accounts: readSchema.extend({ result: query.extend({
    query: z.string(), account_type: z.string(), lifecycle_status: z.string(), limit,
    candidates: z.array(candidate).max(maxRows),
  }) }),
  search_transactions: readSchema.extend({ result: query.extend({
    rows: z.array(summary).max(maxRows),
    filters_applied: z.object({
      account: z.string().nullable(), date_from: z.iso.date().nullable(), date_to: z.iso.date().nullable(),
      narration_contains: z.string().nullable(), limit,
    }),
  }) }),
  get_transaction: readSchema.extend({ result: query.extend({
    ...detail.shape, transaction: detail, rows: z.tuple([detail]),
  }) }),
  run_report: z.discriminatedUnion("report_kind", [
    report.extend({ report_kind: z.literal("account_activity"), rows: z.array(summary).max(maxRows) }),
    report.extend({
      report_kind: z.enum(["account_balance", "trial_balance"]),
      rows: z.array(z.object({ account: z.string(), balance: z.string() })).max(maxRows),
    }),
    report.extend({
      report_kind: z.enum(["income_statement", "cash_flow"]),
      rows: z.array(z.object({ account: z.string(), total: z.string() })).max(maxRows),
    }),
  ]),
};

export async function readStandaloneLedger(
  userId: string, requestId: string, binding: DeploymentBinding, operation: Exclude<McpReadOperation, "preflight">,
  args: Record<string, unknown>,
) {
  // Only successful read envelopes cross this boundary. In particular, never
  // forward downstream diagnostics, private capabilities or executable actions.
  if (!readOperations.includes(operation)) return null;
  try {
    const response = await standaloneRequest(userId, requestId, operation, binding, args);
    if (!response.ok) return null;
    const parsed = readResponses[operation].safeParse(await response.json());
    if (!parsed.success) return null;
    const data = parsed.data;
    if (data.branch !== binding.branch || (data.binding && !sameBinding(binding, data.binding))
      || ("report_kind" in data && data.report_kind !== args.report_kind)) return null;
    const result = "result" in data ? data.result : data;
    const rows = "candidates" in result ? result.candidates : result.rows;
    const omitted = result.total - result.count;
    const requestedLimit = typeof args.limit === "number" ? args.limit : 20;
    if (result.count !== rows.length || result.count > requestedLimit || omitted < 0
      || ("omitted" in result && result.omitted !== omitted)
      || (result.truncated !== undefined && result.truncated !== (omitted > 0))
      || ("transaction" in result && (result.transaction_ref !== args.transaction_ref
        || result.transaction.transaction_ref !== args.transaction_ref || result.rows[0].transaction_ref !== args.transaction_ref))) return null;
    return data;
  } catch {
    return null;
  }
}

export async function checkStandaloneWorkspace(
  userId: string,
  requestId: string,
  binding: DeploymentBinding,
): Promise<StandaloneStatus> {
  return (await checkRuntime(userId, requestId, binding)).status;
}
