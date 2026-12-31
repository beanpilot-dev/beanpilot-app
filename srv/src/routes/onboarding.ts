import { z } from "zod";
import { config } from "../config.js";
import { accessReference, ownerAccess, claimPreview, reservePreview, setupAccess, recordAccess } from "../db/ledger-access.js";
import { currentHostedLedger } from "../db/hosted-ledger.js";
import { getGitHubWorkspaceSnapshot } from "../db/github.js";
import { browserCsrfToken, browserMutationError } from "../lib/mcp-browser.js";
import { modelScope, modelTargetId, selectionState } from "../services/model-policy.js";
import { FastifyInstance, FastifyReply } from "fastify";
import { eq } from "drizzle-orm";
import {
  completeSetup,
  getActiveSetupAttempt,
  getLedgerConfig,
  rowToLedgerConfig,
  getOrCreateActiveSetupAttempt,
  cancelActiveSetup,
  updateSetupDiscovery,
  updateSetupPreview,
} from "../db/onboarding.js";
import { recordRequestUsage } from "../db/usage-events.js";
import { requireOwnerWorkspace } from "../db/workspaces.js";
import { requireAuth } from "../middleware/auth.js";
import { getDb } from "../db/drizzle.js";
import { users } from "../db/schema.js";
import {
  dispatchOnboardingDiscovery,
  dispatchOnboardingSetupConfirm,
  dispatchOnboardingSetupPreview,
  OnboardingSetupRequest,
} from "../services/agent.js";
import { getWorkspaceSetupRepoWithLog } from "../services/github.js";
import {
  getOrCreateRequestId,
  logOperationalEvent,
  requestLogContext,
  safeError,
} from "../lib/logging.js";
import { rateLimit } from "../middleware/rate-limit.js";
import {
  ensureOnboardingWelcomeConversation,
} from "../services/onboarding-welcome.js";

interface EntryBody {
  access_id: string;
  entry_path: string;
  expected_head_sha?: string | null;
}

const initialEntry = "data/main.beancount";
const setupBody = z.strictObject({
  access_id: z.string(),
  operation: z.literal("initialize_ledger"),
  entry_path: z.literal(initialEntry).nullish(),
  ledger_title: z.string().nullish(),
  operating_currency: z.string().nullish(),
  expected_head_sha: z.string().nullish(),
});
type SetupBody = z.infer<typeof setupBody>;

// Reject older two-file previews before minting write credentials. Only the
// digest and setup metadata survive the request, never the entry file itself.
const initialPreview = z.object({
  status: z.literal("preview"),
  operation: z.literal("initialize_ledger"),
  head_sha: z.string().regex(/^(?:[0-9a-f]{40})?$/),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  entry_path: z.literal(initialEntry),
  sidecar_main_path: z.null(),
  sidecar_write_dir: z.null(),
  include_line: z.null().optional(),
  ledger_title: z.string().min(1),
  operating_currency: z.string().min(1).nullable(),
  changes: z.tuple([z.object({ action: z.literal("create"), path: z.literal(initialEntry) })]),
});
const initialPreviewWithFile = initialPreview.extend({
  initial_files: z.strictObject({ [initialEntry]: z.string().min(1) }),
});

function bindingMismatch(reply: FastifyReply, requestId: string) {
  return reply.code(409).send({ code: "BINDING_MISMATCH", request_id: requestId });
}

export default async function onboardingRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Vary", "Cookie, Authorization");
    if (request.headers.authorization || (request.method === "POST" && browserMutationError(request))) {
      return reply.code(403).send({ code: "BROWSER_REQUIRED", request_id: getOrCreateRequestId(request, reply) });
    }
  });

  // Refreshes are local reads, including after setup has already finished.
  app.get("/onboarding/status", async (request, reply) => {
    const userId = request.user!.id;
    const { id } = await requireOwnerWorkspace(userId);
    const snapshot = await getGitHubWorkspaceSnapshot(id, userId);
    if (!snapshot?.accessId) return bindingMismatch(reply, getOrCreateRequestId(request, reply));
    const { workspace } = snapshot;
    // Failed setup keeps a reservation even after GitHub removes access.
    // A disconnected snapshot no longer represents a claim to release.
    const reserved = snapshot.reserved ? snapshot.linked : null;
    const linked = reserved?.repository.enabled_status === "enabled" ? reserved : null;
    const attempt = linked && workspace.integration_status === "setting_up" ? await getActiveSetupAttempt(id) : null;
    return {
      csrf_token: browserCsrfToken(request, reply), access_id: snapshot.accessId, workspace,
      reserved_repository: reserved && { full_name: reserved.repository.full_name },
      repository: linked && { full_name: linked.repository.full_name, branch: linked.repository.default_branch,
        contents: linked.installation.permissions.contents, user_permission: linked.installation.user_permission },
      ledger_config: linked && rowToLedgerConfig(linked.ledger),
      setup_attempt: attempt && attempt.repository_id === linked?.repository.id ? attempt : null,
      welcome_conversation: null,
    };
  });

  app.post("/onboarding/welcome", { preHandler: rateLimit("onboardingMutation") }, async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    const userId = request.user!.id;
    const parsed = z.strictObject({ confirm: z.literal(true), recipient: z.string().max(128), access_id: z.string().regex(/^[a-f0-9]{64}$/) }).safeParse(request.body);
    const workspace = await requireOwnerWorkspace(userId);
    if (!parsed.success || workspace.integration_status !== "ready" || config.personalModels || !config.llmApiKey) {
      return reply.code(409).send({ code: "MODEL_UNAVAILABLE", request_id: requestId });
    }
    const ledger = await currentHostedLedger({ userId, workspaceId: workspace.id });
    if (!ledger || accessReference({ userId, workspaceId: workspace.id, version: ledger.managementVersion }) !== parsed.data.access_id) {
      return reply.code(409).send({ code: "BINDING_MISMATCH", request_id: requestId });
    }
    const scope = await modelScope(userId);
    const { response, targets } = await selectionState(scope, "", true);
    const recipient = response.selected;
    const target = targets.find(item => modelTargetId(item) === parsed.data.recipient);
    if (!target || target.source !== "builtin" || !recipient?.available || !recipient.domain || recipient.source !== "builtin"
      || recipient.id !== parsed.data.recipient) {
      return reply.code(409).send({ code: "MODEL_UNAVAILABLE", request_id: requestId });
    }
    return { welcome_conversation: await ensureOnboardingWelcomeConversation({
      logger: app.log, userId, workspace, requestId, setupKind: "existing_ledger",
      selection: { ...scope, ...target, revision: response.revision },
      repositoryId: ledger.repositoryId, bindingId: ledger.bindingId, locale: await getUserLocale(userId),
    }) };
  });

  app.post("/onboarding/discover", { preHandler: rateLimit("onboardingMutation") }, async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    const context = await setupContext(request.user!.id, requestId, app);
    if (!context.ok) {
      reply.code(context.statusCode);
      return context.body;
    }
    if (accessReference(context.scope) !== asRecord(request.body).access_id) {
      return bindingMismatch(reply, requestId);
    }
    const { workspace, repo } = context;
    const attempt = await getOrCreateActiveSetupAttempt({ scope: context.scope, repositoryId: repo.repositoryId });
    if (!attempt) return bindingMismatch(reply, requestId);

    const result = await dispatchOnboardingDiscovery(
      {
        repo: selectedRepo(repo),
        user_id: request.user!.id,
        request_id: requestId,
      },
      { logger: app.log, requestId, userId: request.user!.id },
    );
    const data = asRecord(result.data);
    if (!result.ok) {
      const current = await setupAccess(request.user!.id, workspace.id, repo.repositoryId);
      if (current?.version !== context.scope.version) return bindingMismatch(reply, requestId);
      reply.code(result.status);
      return data;
    }
    const stage = stageFromDiscovery(data);
    const sidecar = asRecord(data.sidecar);
    const updated = await updateSetupDiscovery({
      scope: context.scope,
      attemptId: attempt.id,
      stage,
      headSha: headShaOrNull(data.head_sha),
      selectedEntryPath: stringOrNull(data.selected_entry_path),
      sidecarMainPath: stringOrNull(sidecar.sidecar_main_path),
      sidecarWriteDir: stringOrNull(sidecar.sidecar_write_dir),
      result: safeAgentResult(data),
      errorCode: stringOrNull(asRecord(data.error).code),
    });
    if (!updated) return bindingMismatch(reply, requestId);
    logOperationalEvent(app.log, "info", "onboarding.discovery.completed", {
      ...requestLogContext(request, requestId),
      user_id: request.user!.id,
      workspace_id: workspace.id,
      stage,
      discovery_status: stringOrNull(data.discovery_status),
    });
    await recordOnboardingUsage(app, {
      requestId,
      userId: request.user!.id,
      workspaceId: workspace.id,
      eventType: "onboarding.discovery.request",
      status: "succeeded",
      metadata: {
        source: "onboarding",
        discovery_status: stringOrNull(data.discovery_status),
      },
    });
    return { ...data, setup_attempt: updated };
  });

  app.post<{ Body: EntryBody }>(
    "/onboarding/entry",
    { preHandler: rateLimit("onboardingMutation") },
    async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    if (!isNonEmptyString(request.body?.entry_path)) {
      reply.code(400);
      return { detail: "entry_path is required", request_id: requestId };
    }
    const context = await setupContext(request.user!.id, requestId, app);
    if (!context.ok) {
      reply.code(context.statusCode);
      return context.body;
    }
    if (accessReference(context.scope) !== asRecord(request.body).access_id) {
      return bindingMismatch(reply, requestId);
    }
    const { workspace, repo } = context;
    const attempt = await getOrCreateActiveSetupAttempt({ scope: context.scope, repositoryId: repo.repositoryId });
    if (!attempt) return bindingMismatch(reply, requestId);
    const result = await dispatchOnboardingDiscovery(
      {
        repo: selectedRepo(repo),
        user_id: request.user!.id,
        request_id: requestId,
        entry_path: request.body.entry_path,
        expected_head_sha: request.body.expected_head_sha ?? attempt.expected_head_sha,
      },
      { logger: app.log, requestId, userId: request.user!.id },
    );
    const data = asRecord(result.data);
    if (!result.ok) {
      const current = await setupAccess(request.user!.id, workspace.id, repo.repositoryId);
      if (current?.version !== context.scope.version) return bindingMismatch(reply, requestId);
      reply.code(result.status);
      return data;
    }
    const discoveryStatus = stringOrNull(data.discovery_status);
    if (discoveryStatus !== "one_candidate") {
      const errorCode = stringOrNull(asRecord(data.error).code) ?? "INVALID_ENTRY_PATH";
      const updated = await updateSetupDiscovery({
        scope: context.scope,
        attemptId: attempt.id,
        stage: "manual_entry_invalid",
        headSha: headShaOrNull(data.head_sha),
        selectedEntryPath: null,
        sidecarMainPath: null,
        sidecarWriteDir: null,
        result: safeAgentResult(data),
        errorCode,
      });
      if (!updated) return bindingMismatch(reply, requestId);
      reply.code(400);
      await recordOnboardingUsage(app, {
        requestId,
        userId: request.user!.id,
        workspaceId: workspace.id,
        eventType: "onboarding.discovery.request",
        status: "failed",
        metadata: {
          source: "onboarding",
          discovery_status: discoveryStatus,
          error_code: errorCode,
        },
      });
      return { ...data, setup_attempt: updated };
    }
    const candidate = Array.isArray(data.candidates)
      ? data.candidates.find(item => asRecord(item).path === data.selected_entry_path) : null;
    const validation = asRecord(asRecord(candidate).validation).status;
    const head = stringOrNull(data.head_sha);
    if (!head || !/^[0-9a-f]{40}$/.test(head) || data.selected_entry_path !== request.body.entry_path
      || (validation !== "valid" && validation !== "balance_errors")) {
      return reply.code(409).send({ code: "INVALID_BEANCOUNT_ENTRY", request_id: requestId });
    }
    const completed = await completeSetup({
      ...context.scope, attemptId: attempt.id, repositoryId: repo.repositoryId,
      entryPath: request.body.entry_path, validation, validatedHeadSha: head,
      operation: "select_entry",
    });
    if (!completed) return bindingMismatch(reply, requestId);
    await recordOnboardingUsage(app, { requestId, workspaceId: workspace.id, userId: request.user!.id,
      eventType: "onboarding.discovery.request", status: "succeeded", metadata: { source: "onboarding", validation } });
    await recordAccess(app.log, request.user!.id, workspace.id, requestId, "read_only", head);
    return { ...data, ready: true, validation_status: validation, branch: repo.branch,
      ledger_config: await getLedgerConfig(workspace.id), welcome_conversation: null };
    },
  );

  app.post<{ Body: SetupBody }>(
    "/onboarding/setup/preview",
    { preHandler: rateLimit("onboardingMutation") },
    async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    if (!setupBody.safeParse(request.body).success) {
      reply.code(400);
      return { detail: "Invalid setup request", request_id: requestId };
    }
    const context = await setupContext(request.user!.id, requestId, app);
    if (!context.ok) {
      reply.code(context.statusCode);
      return context.body;
    }
    if (accessReference(context.scope) !== asRecord(request.body).access_id) {
      return bindingMismatch(reply, requestId);
    }
    const { workspace, repo } = context;
    const attempt = await getOrCreateActiveSetupAttempt({ scope: context.scope, repositoryId: repo.repositoryId });
    if (!attempt) return bindingMismatch(reply, requestId);
    const setupReq = setupRequest(request.body, repo, request.user!.id, requestId, attempt);
    const result = await dispatchOnboardingSetupPreview(setupReq, {
      logger: app.log,
      requestId,
      userId: request.user!.id,
    });
    const data = asRecord(result.data);
    if (!result.ok) {
      const updated = await updateSetupPreview({
        scope: context.scope,
        attemptId: attempt.id,
        stage: `${request.body.operation}_preview_failed`,
        headSha: headShaOrNull(data.head_sha),
        selectedEntryPath: stringOrNull(data.entry_path),
        result: safeAgentResult(data),
        errorCode: stringOrNull(data.code),
      });
      if (!updated) return bindingMismatch(reply, requestId);
      await recordOnboardingUsage(app, {
        requestId,
        userId: request.user!.id,
        workspaceId: workspace.id,
        eventType: "onboarding.setup_preview.request",
        status: "failed",
        metadata: {
          source: "onboarding",
          operation: request.body.operation,
          status_code: result.status,
          error_code: stringOrNull(data.code),
        },
      });
      reply.code(result.status);
      return data;
    }
    const checked = initialPreviewWithFile.safeParse(data);
    if (!checked.success || checked.data.operating_currency !== (setupReq.operating_currency?.trim().toUpperCase() || null)) {
      return reply.code(409).send({ code: "PREVIEW_REQUIRED", request_id: requestId });
    }
    const updated = await updateSetupPreview({
      scope: context.scope,
      attemptId: attempt.id,
      stage: "initialize_ledger_preview",
      headSha: headShaOrNull(data.head_sha),
      selectedEntryPath: stringOrNull(data.entry_path),
      result: { ...safeAgentResult(data), branch: repo.branch },
      errorCode: stringOrNull(data.code),
    });
    if (!updated) return bindingMismatch(reply, requestId);
    await recordOnboardingUsage(app, {
      requestId,
      userId: request.user!.id,
      workspaceId: workspace.id,
      eventType: "onboarding.setup_preview.request",
      status: "succeeded",
      metadata: {
        source: "onboarding",
        operation: request.body.operation,
        status_code: result.status,
      },
    });
    const previewId = await reservePreview(context.scope, checked.data.digest);
    if (!previewId) return bindingMismatch(reply, requestId);
    return { ...data, repository: repo.fullName, branch: repo.branch, setup_attempt: updated, preview_id: previewId };
    },
  );

  app.post("/onboarding/setup/confirm", { preHandler: rateLimit("onboardingMutation") }, async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    const userId = request.user!.id;
    const parsed = z.strictObject({ preview_id: z.string().regex(/^[0-9a-f]{64}$/) }).safeParse(request.body);
    const stale = () => reply.code(409).send({ code: "PREVIEW_REQUIRED", request_id: requestId });
    if (!parsed.success) return stale();
    const context = await setupContext(userId, requestId, app);
    if (!context.ok) return reply.code(context.statusCode).send(context.body);
    const { workspace, repo } = context;
    const attempt = await getActiveSetupAttempt(workspace.id);
    const checked = initialPreview.safeParse(attempt?.preview_result);
    if (!attempt || attempt.stage !== "initialize_ledger_preview" || !checked.success
      || attempt.repository_id !== repo.repositoryId || attempt.preview_result?.branch !== repo.branch
      || attempt.selected_entry_path !== initialEntry
      || attempt.sidecar_main_path !== null || attempt.sidecar_write_dir !== null
      || checked.data.head_sha !== attempt.expected_head_sha) return stale();
    const preview = checked.data;
    const setup = setupRequest(preview, repo, userId, requestId, attempt);
    const logs = { logger: app.log, requestId, userId, workspaceId: workspace.id };
    const recheck = await dispatchOnboardingSetupPreview(setup, logs);
    const current = initialPreviewWithFile.safeParse(recheck.data);
    if (!recheck.ok || !current.success || current.data.digest !== preview.digest
      || current.data.head_sha !== preview.head_sha) return stale();
    const claim = await claimPreview(context.scope, parsed.data.preview_id, preview.digest);
    if (!claim) return stale();
    const write = await getWorkspaceSetupRepoWithLog(workspace.id, userId, logs,
      { purpose: "initialize", version: claim.version });
    if (!write || write.repositoryId !== repo.repositoryId || write.branch !== repo.branch) {
      return reply.code(403).send({ code: "WRITE_DISABLED", request_id: requestId });
    }
    const result = await dispatchOnboardingSetupConfirm({
      ...setup, repo: selectedRepo(write), approved_digest: preview.digest,
    }, logs).catch(() => null);
    const data = asRecord(result?.data);
    const head = stringOrNull(data.head_sha);
    const ok = result?.ok && data.status === "success" && head && /^[0-9a-f]{40}$/.test(head)
      && head !== preview.head_sha && data.operation === preview.operation && data.push_status === "PUSHED: ok"
      && data.entry_path === initialEntry && data.sidecar_main_path === null
      && data.sidecar_write_dir === null && await completeSetup({
        ...claim, attemptId: attempt.id, repositoryId: repo.repositoryId, entryPath: initialEntry,
        operation: "initialize_ledger", validatedHeadSha: head,
      });
    const code = ok ? null : ["PUSH_REJECTED", "PUBLICATION_CONFLICT", "STALE_REPOSITORY", "BEANCOUNT_CHECK_FAILED"]
      .includes(String(data.code)) ? data.code : "PUBLICATION_UNCONFIRMED";
    await recordOnboardingUsage(app, { requestId, userId, workspaceId: workspace.id,
      eventType: "onboarding.setup_confirm.request", status: ok ? "succeeded" : "failed",
      metadata: { source: "onboarding", operation: "initialize_ledger", error_code: code } });
    if (!ok) return reply.code(409).send({ code, request_id: requestId });
    await recordAccess(app.log, userId, workspace.id, requestId, "read_only", head!);
    return { ...data, branch: repo.branch, ready: true, welcome_conversation: null };
  });

  app.post("/onboarding/cancel", { preHandler: rateLimit("onboardingMutation") }, async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    const workspace = await requireOwnerWorkspace(request.user!.id);
    const current = await ownerAccess(request.user!.id, workspace.id);
    if (!current || accessReference(current) !== asRecord(request.body).access_id
      || !await cancelActiveSetup(workspace.id, request.user!.id, current.version)) {
      return reply.code(409).send({ code: "SETUP_UNAVAILABLE", request_id: requestId });
    }
    return { status: "cancelled", request_id: requestId };
  });
}

function selectedRepo(repo: { url: string; token: string; branch?: string; repoId?: number }) {
  return { url: repo.url, token: repo.token, branch: repo.branch,
    github_repository_id: repo.repoId && String(repo.repoId) || undefined };
}

async function setupContext(userId: string, requestId: string, app: FastifyInstance) {
  try {
    const workspace = await requireOwnerWorkspace(userId);
    if (workspace.integration_status !== "setting_up") {
      return {
        ok: false as const,
        statusCode: 409,
        body: {
          code: "BINDING_MISMATCH",
          detail: "Workspace is not in onboarding setup",
          integration_status: workspace.integration_status,
          request_id: requestId,
        },
      };
    }
    const repo = await getWorkspaceSetupRepoWithLog(workspace.id, userId, {
      logger: app.log,
      requestId,
      userId,
      workspaceId: workspace.id,
    });
    const scope = repo && await setupAccess(userId, workspace.id, repo.repositoryId);
    if (!repo || !scope) {
      return {
        ok: false as const,
        statusCode: 400,
        body: { detail: "No selected repository is available", request_id: requestId },
      };
    }
    return { ok: true as const, workspace, repo, scope };
  } catch (error) {
    logOperationalEvent(app.log, "error", "onboarding.context.failed", {
      request_id: requestId,
      user_id: userId,
      ...safeError(error),
    });
    return {
      ok: false as const,
      statusCode: 500,
      body: { detail: "Onboarding setup is unavailable", request_id: requestId },
    };
  }
}

export function setupRequest(
  body: Omit<SetupBody, "access_id">,
  repo: { url: string; token: string; branch?: string; repoId?: number },
  userId: string,
  requestId: string,
  attempt: { expected_head_sha: string | null },
): OnboardingSetupRequest {
  return {
    repo: selectedRepo(repo),
    user_id: userId,
    request_id: requestId,
    operation: body.operation,
    entry_path: initialEntry,
    ledger_title: body.ledger_title ?? null,
    operating_currency: body.operating_currency ?? null,
    expected_head_sha: body.expected_head_sha ?? attempt.expected_head_sha,
  };
}

function stageFromDiscovery(data: Record<string, unknown>): string {
  const status = stringOrNull(data.discovery_status);
  if (status === "clean_repo") return "initialize_available";
  if (status === "one_candidate") return "entry_confirmation_required";
  if (status === "multiple_candidates") return "entry_selection_required";
  if (status === "no_candidate") return "manual_entry_required";
  return "failed";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

export function headShaOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function safeAgentResult(data: Record<string, unknown>): Record<string, unknown> {
  const error = asRecord(data.error);
  return {
    operation: stringOrNull(data.operation), digest: stringOrNull(data.digest),
    status: stringOrNull(data.status),
    discovery_status: stringOrNull(data.discovery_status),
    head_sha: headShaOrNull(data.head_sha),
    stale: data.stale === true,
    selected_entry_path: stringOrNull(data.selected_entry_path),
    entry_path: stringOrNull(data.entry_path),
    sidecar_main_path: stringOrNull(data.sidecar_main_path),
    sidecar_write_dir: stringOrNull(data.sidecar_write_dir),
    ledger_title: stringOrNull(data.ledger_title),
    operating_currency: stringOrNull(data.operating_currency),
    sidecar: data.sidecar ?? null,
    candidates: Array.isArray(data.candidates) ? data.candidates : [],
    changes: Array.isArray(data.changes) ? data.changes : [],
    events: Array.isArray(data.events) ? data.events : [],
    error: error.code ? { code: stringOrNull(error.code) } : null,
    code: stringOrNull(data.code),
  };
}

async function recordOnboardingUsage(app: FastifyInstance, input: {
  requestId: string;
  userId: string;
  workspaceId: string;
  eventType: string;
  status: string;
  metadata: Record<string, unknown>;
}): Promise<void> {
  try {
    await recordRequestUsage({
      userId: input.userId,
      workspaceId: input.workspaceId,
      requestId: input.requestId,
      eventType: input.eventType,
      status: input.status,
      metadata: input.metadata,
    });
  } catch (error) {
    logOperationalEvent(app.log, "warn", "usage.onboarding.persist_failed", {
      request_id: input.requestId,
      user_id: input.userId,
      workspace_id: input.workspaceId,
      ...safeError(error),
    });
  }
}

async function getUserLocale(userId: string): Promise<string | null> {
  const db = getDb();
  const rows = await db
    .select({ locale: users.locale })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return rows[0]?.locale ?? null;
}
