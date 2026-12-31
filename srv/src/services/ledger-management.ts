import { randomUUID } from "node:crypto";
import { z } from "zod";
import { config } from "../config.js";
import { currentHostedLedger } from "../db/hosted-ledger.js";
import { getStandaloneOwner } from "../db/standalone.js";
import { getEnabledRepositoryForWorkspace } from "../db/github.js";
import { getLedgerConfig } from "../db/onboarding.js";
import { accessReference, saveLedgerCheck, standaloneAccess, claimPreview, reservePreview, finishManagement } from "../db/ledger-access.js";
import { acquireGitHubRepository, invalidateExecutionToken } from "./github.js";
import { inspectStandaloneLedger, type DeploymentBinding } from "./standalone-runtime.js";
import { recheckWorkspaceGitHubHealth, ensureFreshWorkspaceGitHubHealth } from "./github-health.js";
import { runtimeLedger } from "./ledger-access.js";
import { hostedGuideBinding, standaloneGuideBinding } from "./guide-context.js";

export class AccessError extends Error {
  constructor(public readonly code: string) { super(code); }
}

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const head = z.string().regex(/^[a-f0-9]{40}$/);
const path = z.string().min(1).max(300);
const plan = z.object({
  status: z.enum(["preview", "success"]), kind: z.enum(["install", "adopt"]),
  head_sha: head, digest, branch: z.string().min(1).max(255), entry_path: path,
  sidecar_main_path: path, sidecar_write_dir: path, include_line: z.string().min(1).max(320),
  existing_files: z.array(path).max(256), file_header: z.string().max(128).optional(),
  diff_digest: digest.optional(),
});
const checked = z.object({
  status: z.literal("ok"), head_sha: head, branch: z.string(),
  preflight: z.object({ status: z.enum(["CLEAN", "BALANCE_ERRORS", "UNCHECKED"]) }),
});
const failure = z.object({ error: z.object({ code: z.enum([
  "WRITE_DISABLED", "BINDING_MISMATCH", "LAYOUT_CONFLICT", "LEDGER_INVALID", "UNSAFE_LEDGER",
  "REPO_AUTH_FAILED", "REPO_UNREACHABLE", "PLUGIN_REJECTED", "CONCURRENT_REVISION",
  "PUBLICATION_CONFLICT", "PUSH_REJECTED", "LOCAL_COMMIT_FAILED", "PUBLICATION_UNCONFIRMED",
]) }) });

type Scope = { userId: string; workspaceId: string; requestId: string };
type Hosted = NonNullable<Awaited<ReturnType<typeof currentHostedLedger>>>;
type Source = Scope & { version: string; branch: string } & (
  | { kind: "github"; hosted: Hosted }
  | { kind: "standalone"; binding: DeploymentBinding }
);

async function source(input: Scope, fresh = false): Promise<Source> {
  const { userId, workspaceId, requestId } = input;
  if (config.standalone) {
    const owner = await getStandaloneOwner();
    if (owner?.userId !== userId || owner.workspace.id !== workspaceId) throw new AccessError("BINDING_MISMATCH");
    const grant = await standaloneAccess(userId, owner.binding);
    if (!grant) throw new AccessError("BINDING_MISMATCH");
    return { ...input, kind: "standalone", version: grant.version, binding: owner.binding, branch: owner.binding.branch };
  }
  const healthy = fresh
    ? (await recheckWorkspaceGitHubHealth({ userId, workspaceId, logContext: input })).status === "healthy"
    : await ensureFreshWorkspaceGitHubHealth({ userId, workspaceId, requestId });
  const hosted = healthy && await currentHostedLedger(input);
  if (!hosted) throw new AccessError("REPO_AUTH_FAILED");
  return { ...input, kind: "github", version: hosted.managementVersion, hosted, branch: hosted.branch };
}

async function privateCall(target: Source, check: boolean, approval?: z.infer<typeof plan>) {
  if (!config.ledgerRuntimeSecret) throw new AccessError("RUNTIME_UNAVAILABLE");
  const { userId, requestId, workspaceId } = target;
  const install = approval?.kind === "install";
  const request: Record<string, unknown> = { user_id: userId, request_id: requestId };
  let token: string | undefined;
  if (target.kind === "github") {
    const { hosted } = target;
    const repo = await acquireGitHubRepository(hosted.repositoryId, { userId, requestId, workspaceId },
      install ? { purpose: "install", version: target.version } : undefined);
    const current = await currentHostedLedger(target);
    if (!repo || !current || current.managementVersion !== target.version || current.bindingId !== hosted.bindingId
      || current.repositoryId !== hosted.repositoryId) throw new AccessError("BINDING_MISMATCH");
    token = repo.token;
    request.repo = { ...repo, github_repository_id: hosted.githubRepositoryId, ...(!check && { branch: target.branch }) };
    if (check) Object.assign(request, { operation: "preflight", branch: target.branch, ledger: runtimeLedger(hosted.ledger),
      execution_id: randomUUID(), arguments: {} });
    else request.entry_path = hosted.ledger.entry_path;
  } else {
    const current = await standaloneAccess(userId, target.binding);
    if (!current || current.version !== target.version) throw new AccessError("BINDING_MISMATCH");
    request.binding = target.binding;
  }
  if (approval) request.approved_digest = approval.digest;
  const uncertain = install ? "PUBLICATION_UNCONFIRMED" : "RUNTIME_UNAVAILABLE";
  try {
    const url = config.agentCoreUrl.replace(/\/$/, "") + "/ledger/v1/" + (check ? "execute" : "management");
    const response = await fetch(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(install ? 110_000 : 60_000),
      headers: { "Content-Type": "application/json", "X-Agent-Core-Secret": config.ledgerRuntimeSecret, "X-Request-Id": requestId },
      body: JSON.stringify(request),
    });
    const data: unknown = await response.json();
    const error = failure.safeParse(data);
    if (error.success && response.status < 500) {
      if (token && error.data.error.code === "REPO_AUTH_FAILED") invalidateExecutionToken(token);
      throw new AccessError(error.data.error.code);
    }
    if (!response.ok) throw new AccessError(uncertain);
    return data;
  } catch (error) {
    if (error instanceof AccessError) throw error;
    throw new AccessError(uncertain);
  }
}

export async function inspectAccess(input: Scope, fresh: boolean) {
  const started = new Date();
  const target = await source(input, fresh);
  const { userId, workspaceId, requestId } = input;
  if (target.kind === "standalone") {
    const result = await inspectStandaloneLedger(userId, requestId, target.binding);
    if (result.status !== "ready" || !result.source) throw new AccessError(result.status.toUpperCase());
    const current = await standaloneAccess(userId, target.binding);
    if (!current || current.managementId !== result.managementId) throw new AccessError("BINDING_MISMATCH");
    if (current.version !== target.version) {
      // The shared preflight can retire this grant on a read-only remount.
      if (current.managementId || result.source.write_access !== "read") throw new AccessError("BINDING_MISMATCH");
      target.version = current.version;
    }
    return {
      ...result.source, access_id: accessReference(target), branch: target.branch, head_sha: result.headSha, validation: result.validation,
      checked_at: new Date().toISOString(), management_enabled: !!result.managementId,
      guide_binding: standaloneGuideBinding(workspaceId, target.binding, result.managementId),
    };
  }
  const { hosted } = target;
  const ledger = await getLedgerConfig(workspaceId);
  const linked = await getEnabledRepositoryForWorkspace(workspaceId);
  if (!ledger || linked?.repository.id !== hosted.repositoryId) throw new AccessError("BINDING_MISMATCH");
  const live = fresh && checked.safeParse(await privateCall(target, true));
  if (live && (!live.success || live.data.branch !== hosted.branch || live.data.preflight.status === "UNCHECKED")) {
    throw new AccessError("LEDGER_INVALID");
  }
  const timestamp = live ? await saveLedgerCheck(target, hosted.repositoryId, live.data.head_sha,
    live.data.preflight.status === "CLEAN" ? "CLEAN" : "BALANCE_ERRORS", started) : ledger.validated_at?.toISOString();
  if (live && !timestamp) throw new AccessError("BINDING_MISMATCH");
  return {
    kind: "github", access_id: accessReference(target), branch: hosted.branch, entry_path: hosted.ledger.entry_path,
    head_sha: live ? live.data.head_sha : ledger.validated_head_sha,
    checked_at: timestamp,
    validation: live ? live.data.preflight.status : ledger.validation_status === "balance_errors" ? "BALANCE_ERRORS" : "CLEAN",
    management_enabled: !!hosted.ledger.management_id, sidecar_write_dir: hosted.ledger.sidecar_write_dir || null,
    guide_binding: hostedGuideBinding(hosted),
    write_access: hosted.writeAvailable ? "write" : "read",
    installation_access: linked.installation.permissions.contents === "write" ? "write" : "read",
    repository: linked.repository.full_name,
  };
}

export async function manageAccess(input: Scope, confirmation: { preview_id: string } | { access_id: string }) {
  const nonce = "preview_id" in confirmation ? confirmation.preview_id : undefined;
  const target = await source(input, !!nonce);
  if ("access_id" in confirmation && accessReference(target) !== confirmation.access_id) throw new AccessError("BINDING_MISMATCH");
  if (target.kind === "github" && (!target.hosted.writeAvailable || target.hosted.ledger.management_id)) {
    throw new AccessError("WRITE_DISABLED");
  }
  const result = plan.safeParse(await privateCall(target, false));
  if (!result.success || result.data.status !== "preview" || result.data.branch !== target.branch
    || (target.kind === "github" && target.hosted.ledger.entry_path !== result.data.entry_path)) {
    throw new AccessError("BINDING_MISMATCH");
  }
  const preview = result.data;
  if (!nonce) {
    const previewId = await reservePreview(target, preview.digest);
    if (!previewId) throw new AccessError("PREVIEW_REQUIRED");
    return { ...preview, preview_id: previewId, repository: target.kind === "github" ? target.hosted.repository : undefined };
  }
  const claim = await claimPreview(target, nonce, preview.digest);
  if (!claim) throw new AccessError("PREVIEW_REQUIRED");
  const applied = plan.safeParse(await privateCall({ ...target, version: claim.version }, false, preview));
  const uncertain = preview.kind === "install" ? "PUBLICATION_UNCONFIRMED" : "BINDING_MISMATCH";
  if (!applied.success || applied.data.status !== "success" || applied.data.digest !== preview.digest
    || applied.data.branch !== preview.branch || applied.data.kind !== preview.kind
    || (applied.data.head_sha === preview.head_sha) !== (preview.kind === "adopt")) throw new AccessError(uncertain);
  const enabled = await finishManagement(claim, target.kind === "github" ? {
    repositoryId: target.hosted.repositoryId, entry: preview.entry_path, head: applied.data.head_sha,
    main: preview.sidecar_main_path, directory: preview.sidecar_write_dir,
  } : undefined).catch(() => false);
  if (!enabled) throw new AccessError(uncertain);
  return applied.data;
}
