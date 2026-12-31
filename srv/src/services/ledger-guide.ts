import { approvedVersion, runtimeLedger } from "./ledger-access.js";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { config } from "../config.js";
import { getStandaloneOwner } from "../db/standalone.js";
import { STANDALONE_TTL_MS } from "../lib/standalone-proposal-memory.js";
import { getMcpRepoToken, invalidateExecutionToken } from "./github.js";
import { resolveHostedMcpTarget, type ResolvedMcpConnection } from "./mcp-connections.js";
import { canonicalJson, type RuntimeDispatchResult } from "./mcp-proposals.js";
import { bindingSchema, sameBinding, standaloneRequest, type DeploymentBinding } from "./standalone-runtime.js";
import { publishSealedAction } from "./ledger-publication.js";
import {
  guideChangeSchema, guideFailureCode, guideReviewSchema, GuideUnavailable,
  ledgerRevision, projectGuide, type GuideChange, type GuideInfo, type GuideReview,
} from "./ledger-guide-contract.js";

export { guideChangeSchema, guideReviewSchema, GuideUnavailable, type GuideChange, type GuideReview };

// Keep the read failure separate from the public guide-edit error contract.
// Only an explicit mismatch is evidence that a different ledger was selected.
export class LedgerPreflightError extends GuideUnavailable {
  constructor(readonly reason: "REPO_UNREACHABLE" | "REPO_AUTH_FAILED" | "BINDING_MISMATCH" | "LEDGER_UNAVAILABLE" = "LEDGER_UNAVAILABLE") {
    super();
  }
}
interface GuideBinding {
  managementId?: string | null;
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
const identity = ({ workspaceId, repositoryId, configRevision, branch, managementId }: Target): GuideBinding =>
  ({ workspaceId, repositoryId, configRevision, branch, managementId });
export function sameGuideTarget(a: GuideBinding, b: GuideBinding): boolean {
  return a.managementId === b.managementId && a.workspaceId === b.workspaceId && sameBinding(bindingOf(a), bindingOf(b));
}

async function ownerTarget(userId: string, requestId: string, approved?: OwnerGuidePreview): Promise<Target> {
  if (config.demo || !config.ledgerRuntimeSecret) throw new GuideUnavailable();
  if (config.standalone) {
    const owner = await getStandaloneOwner();
    if (!owner || owner.userId !== userId) throw new GuideUnavailable();
    const { source_id, branch, config_version } = owner.binding;
    const managementId = owner.workspace.managementEnabled ? owner.workspace.managementVersion : null;
    const target = { workspaceId: owner.workspace.id, repositoryId: source_id, branch, configRevision: config_version, managementId };
    if (approved && (!managementId || !sameGuideTarget(approved, target)
      || approvedVersion(approved.canonicalAction) !== managementId)) throw new GuideUnavailable();
    return target;
  }
  const target = await resolveHostedMcpTarget(userId, { requestId });
  if (!target) throw new GuideUnavailable();
  const { workspace, linked: { installation, repository }, ledger, revision } = target;
  const managementId = ledger.management_id;
  const selected = { workspaceId: workspace.id, repositoryId: repository.id, branch: target.defaultBranch,
    configRevision: revision, managementId };
  if (approved && (!managementId || !sameGuideTarget(approved, selected)
    || approvedVersion(approved.canonicalAction) !== managementId)) throw new GuideUnavailable();
  const token = await getMcpRepoToken({
    workspaceId: workspace.id, installationId: installation.installation_id,
    repositoryId: repository.repo_id, userId,
    publication: approved ? { purpose: "ledger", version: target.managementVersion } : undefined,
  });
  return { ...selected, hosted: { ledger, repo: {
      url: `https://github.com/${repository.full_name}.git`, token, github_repository_id: String(repository.repo_id),
    } } };
}

function hostedLayout({ ledger }: HostedAccess) {
  return { entry_path: ledger.entry_path, sidecar_main_path: ledger.sidecar_main_path, sidecar_write_dir: ledger.sidecar_write_dir };
}

async function callRuntime(target: Target, userId: string, requestId: string, operation: "preflight" | "prepare_guide_change",
  args: Record<string, unknown>) {
  if (!config.ledgerRuntimeSecret || config.demo || config.standalone === Boolean(target.hosted)) throw new GuideUnavailable();
  const response = target.hosted ? await fetch(`${config.agentCoreUrl.replace(/\/$/, "")}/ledger/v1/execute`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { "Content-Type": "application/json", "X-Agent-Core-Secret": config.ledgerRuntimeSecret, "X-Request-Id": requestId },
    body: JSON.stringify({
      protocol_version: "ledger.v1", execution_id: randomUUID(), request_id: requestId,
      user_id: userId, operation, branch: target.branch, repo: target.hosted.repo, ledger: runtimeLedger(target.hosted.ledger), arguments: args,
    }),
  }) : await standaloneRequest(userId, requestId, operation, bindingOf(target), args);
  const body: unknown = await response.json();
  const failure = z.object({ status: z.literal("error"), receipt: z.never().optional(), error: z.object({ code: z.string() }) }).safeParse(body);
  if (target.hosted && failure.success && failure.data.error.code === "REPO_AUTH_FAILED") invalidateExecutionToken(target.hosted.repo.token);
  return { response, body, failureCode: failure.success ? failure.data.error.code : undefined };
}

const preflight = z.object({
  status: z.literal("ok"), error: z.never().optional(), branch: z.string(), head_sha: ledgerRevision,
  preflight: z.object({ status: z.enum(["CLEAN", "BALANCE_ERRORS", "UNCHECKED"]) }),
  binding: z.unknown().optional(), guide: z.unknown().optional(),
});

export async function readGuideStatus(userId: string, requestId: string, target: Target,
  include = false, allowRepair = false): Promise<OwnerGuideStatus> {
  const { response, body, failureCode } = await callRuntime(target, userId, requestId, "preflight", include ? { include_guide: true } : {});
  if (failureCode === "REPO_UNREACHABLE" || failureCode === "REPO_AUTH_FAILED" || failureCode === "BINDING_MISMATCH") {
    throw new LedgerPreflightError(failureCode);
  }
  const parsed = preflight.safeParse(body);
  if (!response.ok || !parsed.success || (!target.hosted && !bindingSchema.safeParse(parsed.data.binding).success)) {
    throw new LedgerPreflightError();
  }
  if (parsed.data.branch !== target.branch || (!target.hosted && !isDeepStrictEqual(parsed.data.binding, bindingOf(target)))) {
    throw new LedgerPreflightError("BINDING_MISMATCH");
  }
  const { status } = parsed.data.preflight;
  // Preparation, clear and undo require clean validation. Raw reads keep only the binding.
  if (status !== "CLEAN" && !allowRepair) throw new GuideUnavailable();
  if (status === "UNCHECKED") return { ...identity(target), head_sha: parsed.data.head_sha };
  // Editability is private owner UI metadata, never part of MCP's guide projection.
  const editable = status === "CLEAN" && include && z.object({ editable: z.literal(true) }).safeParse(parsed.data.guide).success;
  return { ...identity(target), head_sha: parsed.data.head_sha, editable, guide: projectGuide(parsed.data.guide, include) };
}

export async function readBoundGuide(userId: string, requestId: string, include: boolean, allowRepair: boolean): Promise<OwnerGuideStatus> {
  const target = await ownerTarget(userId, requestId);
  const status = await readGuideStatus(userId, requestId, target, include, allowRepair);
  if (!sameGuideTarget(target, await ownerTarget(userId, requestId))) throw new LedgerPreflightError("BINDING_MISMATCH");
  return status;
}

// Document and edit callers only need to know whether a verified view exists.
export async function ownerGuideStatus(userId: string, requestId: string, include = false, allowRepair = false): Promise<OwnerGuideStatus | null> {
  const status = await readBoundGuide(userId, requestId, include, allowRepair).catch(() => null);
  return status?.guide || allowRepair ? status : null;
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
  if (!target.managementId) throw new GuideUnavailable();
  const binding = { base_head_sha, branch, owner: userId, management_id: target.managementId, ...(target.hosted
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

export async function prepareOwnerGuide(
  userId: string, requestId: string, expected: OwnerGuideStatus, args: GuideChange, undoParent?: string,
): Promise<OwnerGuidePreview | null> {
  try {
    const target = await ownerTarget(userId, requestId);
    // Two branches or repositories can point at exactly the same commit.
    // Never dispatch a private draft to a new selection, even for a preview.
    if (!sameGuideTarget(expected, target) || expected.head_sha !== args.expected_head_sha) {
      throw new GuideUnavailable();
    }
    const preview = await prepareGuide(userId, requestId, target, args, undoParent);
    if (!sameGuideTarget(target, await ownerTarget(userId, requestId))) throw new GuideUnavailable();
    return preview;
  } catch (error) {
    throw error instanceof GuideUnavailable ? error : new GuideUnavailable();
  }
}

export async function publishOwnerGuide(userId: string, requestId: string, operationId: string,
  preview: OwnerGuidePreview): Promise<RuntimeDispatchResult> {
  try {
    if (preview.expiresAt.getTime() <= Date.now()) return { outcome: "failed", code: "BINDING_MISMATCH" };
    const target = await ownerTarget(userId, requestId, preview);
    if (!sameGuideTarget(target, preview) || preview.expiresAt.getTime() <= Date.now()) return { outcome: "failed", code: "BINDING_MISMATCH" };
    return publishSealedAction(bindingOf(target), operationId, requestId, {
      owner_user_id: userId, branch: target.branch, base_head_sha: preview.baseHeadSha,
      payload_digest: "sha256:" + hash(canonicalJson(preview.canonicalAction, true)),
      canonical_action: preview.canonicalAction,
    }, target.hosted);
  } catch { return { outcome: "failed", code: "BINDING_MISMATCH" }; }
}
