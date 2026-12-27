import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { config } from "../config.js";
import { getStandaloneOwner } from "../db/standalone.js";
import { STANDALONE_TTL_MS } from "../lib/standalone-proposal-memory.js";
import { getMcpRepoToken, invalidateExecutionToken } from "./github.js";
import { resolveHostedMcpTarget, type ResolvedMcpConnection } from "./mcp-connections.js";
import { canonicalJson, type RuntimeDispatchResult } from "./mcp-proposals.js";
import { sameBinding, standaloneRequest, type DeploymentBinding } from "./standalone-runtime.js";
import { standaloneFailure } from "./standalone-publication.js";
import {
  guideChangeSchema, guideFailureCode, guideReviewSchema, GuideUnavailable,
  ledgerRevision, projectGuide, type GuideChange, type GuideInfo, type GuideReview,
} from "./ledger-guide-contract.js";

export { guideChangeSchema, guideReviewSchema, GuideUnavailable, type GuideChange, type GuideReview };
interface GuideBinding {
  workspaceId: string;
  repositoryId: string;
  branch: string;
  configRevision: string;
}
export interface OwnerGuideStatus extends GuideBinding {
  editable?: boolean;
  guide?: GuideInfo & { text?: string };
  head_sha: string;
}
export interface OwnerGuidePreview extends GuideBinding {
  guide: GuideReview;
  baseHeadSha: string;
  canonicalAction: Record<string, unknown>;
  exactReview: Record<string, unknown>;
  expiresAt: Date;
}
type HostedAccess = Pick<ResolvedMcpConnection, "repo" | "ledger">;
type Target = GuideBinding & { hosted?: HostedAccess };
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const bindingOf = (target: Target): DeploymentBinding => ({
  source_id: target.repositoryId, branch: target.branch, config_version: target.configRevision,
});
const identity = ({ workspaceId, repositoryId, configRevision, branch }: Target): GuideBinding =>
  ({ workspaceId, repositoryId, configRevision, branch });
export function sameGuideTarget(a: GuideBinding, b: GuideBinding): boolean {
  return a.workspaceId === b.workspaceId && sameBinding(bindingOf(a), bindingOf(b));
}

async function ownerTarget(userId: string, requestId: string, write = false): Promise<Target> {
  if (config.demo || !config.ledgerRuntimeSecret) throw new GuideUnavailable();
  if (config.standalone) {
    const owner = await getStandaloneOwner();
    if (!owner || owner.userId !== userId) throw new GuideUnavailable();
    const { source_id, branch, config_version } = owner.binding;
    return { workspaceId: owner.workspace.id, repositoryId: source_id, branch, configRevision: config_version };
  }
  const target = await resolveHostedMcpTarget(userId, { requestId });
  if (!target) throw new GuideUnavailable();
  const { workspace, linked: { installation, repository }, ledger, revision } = target;
  const token = await getMcpRepoToken({
    workspaceId: workspace.id, installationId: installation.installation_id,
    repositoryId: repository.repo_id, accessMode: write ? "write" : "read",
  });
  return { workspaceId: workspace.id, repositoryId: repository.id, branch: repository.default_branch || "main",
    configRevision: revision, hosted: { ledger, repo: { url: `https://github.com/${repository.full_name}.git`, token } } };
}

function hostedLayout({ ledger }: HostedAccess) {
  return { entry_path: ledger.entry_path, sidecar_main_path: ledger.sidecar_main_path, sidecar_write_dir: ledger.sidecar_write_dir };
}

async function callRuntime(target: Target, userId: string, requestId: string, operation: "preflight" | "prepare_guide_change" | "apply_sealed_plan",
  args: Record<string, unknown>, approved?: { execution_id: string; expected_head_sha: string; sealed_action: Record<string, unknown> }) {
  if (!config.ledgerRuntimeSecret || config.demo || config.standalone === Boolean(target.hosted)) throw new GuideUnavailable();
  const response = target.hosted ? await fetch(`${config.agentCoreUrl.replace(/\/$/, "")}/ledger/v1/execute`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(approved ? 110_000 : 30_000),
    headers: { "Content-Type": "application/json", "X-Agent-Core-Secret": config.ledgerRuntimeSecret, "X-Request-Id": requestId },
    body: JSON.stringify({
      protocol_version: "ledger.v1", execution_id: randomUUID(), request_id: requestId, ...approved,
      user_id: userId, operation, branch: target.branch, repo: target.hosted.repo, ledger: hostedLayout(target.hosted), arguments: args,
    }),
  }) : await standaloneRequest(userId, requestId, operation, bindingOf(target), args, approved);
  const body: unknown = await response.json();
  const failure = z.object({ status: z.literal("error"), receipt: z.never().optional(), error: z.object({ code: z.string() }) }).safeParse(body);
  if (target.hosted && failure.success && failure.data.error.code === "REPO_AUTH_FAILED") invalidateExecutionToken(target.hosted.repo.token);
  return { response, body, failureCode: failure.success ? failure.data.error.code : undefined };
}

const preflight = z.object({
  status: z.literal("ok"), error: z.never().optional(), branch: z.string(), head_sha: ledgerRevision,
  preflight: z.object({ status: z.literal("CLEAN") }), binding: z.unknown().optional(), guide: z.unknown().optional(),
});

const repairSnapshot = z.object({
  status: z.literal("error"), branch: z.string(), head_sha: ledgerRevision,
  preflight: z.object({ balance_errors_only: z.literal(true) }),
});

export async function readGuideStatus(userId: string, requestId: string, target: Target,
  include = false, allowRepair = false): Promise<OwnerGuideStatus> {
  const { response, body } = await callRuntime(target, userId, requestId, "preflight", include ? { include_guide: true } : {});
  if (allowRepair && target.hosted) {
    // Let the existing restricted balance-repair workflow load the ledger.
    // It must never receive preferences or a memory mutation tool.
    const repair = repairSnapshot.safeParse(body);
    if (repair.success && repair.data.branch === target.branch) {
      return { ...identity(target), head_sha: repair.data.head_sha };
    }
  }
  const parsed = preflight.safeParse(body);
  if (!response.ok || !parsed.success || parsed.data.branch !== target.branch
    || (!target.hosted && !isDeepStrictEqual(parsed.data.binding, bindingOf(target)))) throw new GuideUnavailable();
  // Editability is private owner UI metadata, never part of MCP's guide projection.
  const editable = include && z.object({ editable: z.literal(true) }).safeParse(parsed.data.guide).success;
  return { ...identity(target), head_sha: parsed.data.head_sha, editable, guide: projectGuide(parsed.data.guide, include) };
}

export async function ownerGuideStatus(userId: string, requestId: string, include = false, allowRepair = false): Promise<OwnerGuideStatus | null> {
  try {
    const target = await ownerTarget(userId, requestId);
    const status = await readGuideStatus(userId, requestId, target, include, allowRepair);
    return (status.guide || allowRepair) && sameGuideTarget(target, await ownerTarget(userId, requestId)) ? status : null;
  } catch { return null; }
}

const reviewSchema = z.object({
  title: z.string().max(200), owner: z.string(), branch: z.string(), base_head_sha: ledgerRevision,
  guide: guideReviewSchema, operations: z.tuple([z.object({ kind: z.literal("guide_change") })]),
  target_files: z.tuple([z.string().regex(/^(?:[^/\\:\x00-\x1f]+\/)*LEDGER\.md$/).refine(p => !p.split("/").some(part => part === "." || part === ".."))]),
  diff: z.string().min(1).max(64 * 1024), validation: z.object({ status: z.literal("CLEAN") }),
});
const prepared = z.object({
  status: z.literal("approval_required"), head_sha: ledgerRevision, base_head_sha: ledgerRevision, branch: z.string(),
  error: z.never().optional(), review: z.unknown(),
  action: z.looseObject({
    action_type: z.literal("guide_change"), schema_version: z.literal(1),
    digest: z.string().min(1), signature: z.string().min(1), runtime_seal: z.string().regex(/^hmac-sha256:[a-f0-9]{64}$/),
    expires_at: z.iso.datetime({ offset: true }),
    execution_spec: z.looseObject({ runtime_binding: z.unknown(), mutation_plan: z.unknown() }),
    display: z.looseObject({ kind: z.literal("guide_change_preview"), review: z.unknown() }),
  }),
});

export function projectGuidePreview(body: unknown, userId: string, target: Target, args: GuideChange, undoParent?: string): OwnerGuidePreview {
  const result = prepared.safeParse(body);
  if (!result.success) throw new GuideUnavailable();
  const { base_head_sha, head_sha, branch, action, review } = result.data;
  const safe = reviewSchema.safeParse(review);
  const binding = { base_head_sha, branch, owner: userId, ...(target.hosted
    ? { ledger: hostedLayout(target.hosted), source_digest: hash(target.hosted.repo.url) }
    : { deployment: bindingOf(target) }) };
  if (!safe.success || branch !== target.branch || base_head_sha !== head_sha || head_sha !== args.expected_head_sha
    || safe.data.base_head_sha !== head_sha || safe.data.branch !== branch || safe.data.owner !== userId
    || !isDeepStrictEqual(action.display.review, review)
    || !isDeepStrictEqual(action.execution_spec.runtime_binding, binding)) throw new GuideUnavailable();
  const { guide, target_files } = safe.data;
  const { expected_head_sha: _, ...edit } = args;
  if (guide.action !== args.action || guide.before !== args.before || guide.after !== args.after
    || !isDeepStrictEqual(action.execution_spec.mutation_plan, {
      kind: "guide_change", target_file: target_files[0], ...edit,
      ...(undoParent && { undo_parent_sha: undoParent }), old_digest: guide.old_digest, new_digest: guide.new_digest,
    })) throw new GuideUnavailable();
  const expiresAt = new Date(Math.min(Date.parse(action.expires_at), Date.now() + STANDALONE_TTL_MS));
  if (expiresAt.getTime() <= Date.now()) throw new GuideUnavailable();
  return { ...identity(target), guide, canonicalAction: action, exactReview: safe.data, baseHeadSha: head_sha, expiresAt };
}

export async function prepareGuide(userId: string, requestId: string, target: Target, args: GuideChange, undoParent?: string): Promise<OwnerGuidePreview | null> {
  const parsed = guideChangeSchema.safeParse(args);
  if (!parsed.success) throw new GuideUnavailable("INVALID_ARGUMENTS");
  const status = await readGuideStatus(userId, requestId, target);
  if (!status.guide || status.guide.state === "rejected") throw new GuideUnavailable();
  if (status.head_sha !== args.expected_head_sha) throw new GuideUnavailable("CONCURRENT_REVISION");
  const { response, body, failureCode } = await callRuntime(target, userId, requestId, "prepare_guide_change", {
    ...parsed.data, ...(undoParent && { undo_parent_sha: undoParent }),
  });
  const known = guideFailureCode.safeParse(failureCode);
  if (known.success) throw new GuideUnavailable(known.data);
  if (!response.ok) throw new GuideUnavailable();
  const unchanged = z.object({ status: z.literal("ok"), unchanged: z.literal(true), head_sha: ledgerRevision }).safeParse(body);
  if (unchanged.success && unchanged.data.head_sha === args.expected_head_sha) return null;
  const preview = projectGuidePreview(body, userId, target, parsed.data, undoParent);
  if (preview.guide.old_digest !== (status.guide.digest ?? null)) throw new GuideUnavailable();
  return preview;
}

export async function prepareOwnerGuide(userId: string, requestId: string, args: GuideChange, undoParent?: string): Promise<OwnerGuidePreview | null> {
  try {
    const target = await ownerTarget(userId, requestId);
    const preview = await prepareGuide(userId, requestId, target, args, undoParent);
    if (!sameGuideTarget(target, await ownerTarget(userId, requestId))) throw new GuideUnavailable();
    return preview;
  } catch (error) {
    throw error instanceof GuideUnavailable ? error : new GuideUnavailable();
  }
}

export async function publishGuide(userId: string, requestId: string, operationId: string,
  target: Target, baseHeadSha: string, action: Record<string, unknown>): Promise<RuntimeDispatchResult> {
  try {
    const { response, body, failureCode } = await callRuntime(target, userId, requestId, "apply_sealed_plan", {}, {
      execution_id: operationId, expected_head_sha: baseHeadSha, sealed_action: {
        owner_user_id: userId, branch: target.branch, base_head_sha: baseHeadSha,
        payload_digest: "sha256:" + hash(canonicalJson(action, true)), canonical_action: action,
      },
    });
    const parsed = z.object({ status: z.literal("ok"), error: z.never().optional(), receipt: z.object({
      status: z.literal("published"), commit_sha: ledgerRevision, branch: z.literal(target.branch), operation_id: z.literal(operationId),
    }) }).safeParse(body);
    if (response.ok && parsed.success && parsed.data.receipt.commit_sha !== baseHeadSha) {
      return { outcome: "succeeded", receipt: parsed.data.receipt };
    }
    if (response.status < 500 && failureCode && standaloneFailure(failureCode)) {
      return { outcome: "failed", code: failureCode };
    }
  } catch { /* No retry after an ambiguous handoff. */ }
  return { outcome: "unknown" };
}

export async function publishOwnerGuide(userId: string, requestId: string, operationId: string,
  preview: OwnerGuidePreview): Promise<RuntimeDispatchResult> {
  try {
    const target = await ownerTarget(userId, requestId, true);
    if (!sameGuideTarget(target, preview) || preview.expiresAt.getTime() <= Date.now()) return { outcome: "failed", code: "BINDING_MISMATCH" };
    return publishGuide(userId, requestId, operationId, target, preview.baseHeadSha, preview.canonicalAction);
  } catch { return { outcome: "failed", code: "BINDING_MISMATCH" }; }
}
