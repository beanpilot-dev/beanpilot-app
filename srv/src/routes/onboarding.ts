import { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import {
  completeSetup,
  ensureLedgerConfig,
  getActiveSetupAttempt,
  getLedgerConfig,
  getOrCreateActiveSetupAttempt,
  markSetupAttemptStatus,
  updateSetupDiscovery,
  updateSetupPreview,
} from "../db/onboarding.js";
import { recordRequestUsage } from "../db/usage-events.js";
import { requireOwnerWorkspace, transitionWorkspaceIntegrationStatus } from "../db/workspaces.js";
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
  WelcomeConversation,
} from "../services/onboarding-welcome.js";

interface EntryBody {
  entry_path: string;
  expected_head_sha?: string | null;
}

interface SetupBody {
  operation: "initialize_ledger" | "install_sidecar";
  entry_path?: string | null;
  sidecar_main_path?: string | null;
  sidecar_write_dir?: string | null;
  ledger_title?: string | null;
  operating_currency?: string | null;
  expected_head_sha?: string | null;
}

export default async function onboardingRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);

  app.get("/onboarding/status", async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    const context = await setupContext(request.user!.id, requestId, app);
    if (!context.ok) {
      reply.code(context.statusCode);
      return context.body;
    }
    const { workspace, repo } = context;
    const config = await ensureLedgerConfig({
      workspaceId: workspace.id,
      repositoryId: repo.repositoryId,
    });
    const attempt = workspace.integration_status === "setting_up"
      ? await getOrCreateActiveSetupAttempt({
        workspaceId: workspace.id,
        repositoryId: repo.repositoryId,
      })
      : await getActiveSetupAttempt(workspace.id);
    const welcomeConversation = workspace.integration_status === "ready"
      ? await ensureOnboardingWelcomeConversation({
        logger: app.log,
        userId: request.user!.id,
        workspace,
        requestId,
        setupKind: setupKindFromAttempt(attempt),
        repositoryId: repo.repositoryId,
        locale: await getUserLocale(request.user!.id),
      })
      : null;
    return {
      workspace: {
        id: workspace.id,
        name: workspace.name,
        integration_status: workspace.integration_status,
        integration_status_reason: workspace.integration_status_reason,
      },
      repository: {
        full_name: repo.fullName,
      },
      ledger_config: config,
      setup_attempt: attempt,
      welcome_conversation: welcomeConversation,
    };
  });

  app.post("/onboarding/discover", { preHandler: rateLimit("onboardingMutation") }, async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    const context = await setupContext(request.user!.id, requestId, app);
    if (!context.ok) {
      reply.code(context.statusCode);
      return context.body;
    }
    const { workspace, repo } = context;
    await ensureLedgerConfig({ workspaceId: workspace.id, repositoryId: repo.repositoryId });
    const attempt = await getOrCreateActiveSetupAttempt({
      workspaceId: workspace.id,
      repositoryId: repo.repositoryId,
    });

    const result = await dispatchOnboardingDiscovery(
      {
        repo: { url: repo.url, token: repo.token },
        user_id: request.user!.id,
        request_id: requestId,
      },
      { logger: app.log, requestId, userId: request.user!.id },
    );
    const data = asRecord(result.data);
    if (!result.ok) {
      reply.code(result.status);
      return data;
    }
    const stage = stageFromDiscovery(data);
    const sidecar = asRecord(data.sidecar);
    const updated = await updateSetupDiscovery({
      attemptId: attempt.id,
      stage,
      headSha: headShaOrNull(data.head_sha),
      selectedEntryPath: stringOrNull(data.selected_entry_path),
      sidecarMainPath: stringOrNull(sidecar.sidecar_main_path),
      sidecarWriteDir: stringOrNull(sidecar.sidecar_write_dir),
      result: safeAgentResult(data),
      errorCode: stringOrNull(asRecord(data.error).code),
    });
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
    const { workspace, repo } = context;
    const attempt = await getOrCreateActiveSetupAttempt({
      workspaceId: workspace.id,
      repositoryId: repo.repositoryId,
    });
    const result = await dispatchOnboardingDiscovery(
      {
        repo: { url: repo.url, token: repo.token },
        user_id: request.user!.id,
        request_id: requestId,
        entry_path: request.body.entry_path,
        expected_head_sha: request.body.expected_head_sha ?? attempt.expected_head_sha,
      },
      { logger: app.log, requestId, userId: request.user!.id },
    );
    const data = asRecord(result.data);
    if (!result.ok) {
      reply.code(result.status);
      return data;
    }
    const discoveryStatus = stringOrNull(data.discovery_status);
    const sidecar = asRecord(data.sidecar);
    if (discoveryStatus !== "one_candidate") {
      const errorCode = stringOrNull(asRecord(data.error).code) ?? "INVALID_ENTRY_PATH";
      const updated = await updateSetupDiscovery({
        attemptId: attempt.id,
        stage: "manual_entry_invalid",
        headSha: headShaOrNull(data.head_sha),
        selectedEntryPath: null,
        sidecarMainPath: null,
        sidecarWriteDir: null,
        result: safeAgentResult(data),
        errorCode,
      });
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
    const sidecarStatus = stringOrNull(sidecar.status);
    const stage = sidecarStatus === "configured" ? "ready_to_complete" : "sidecar_required";
    const updated = await updateSetupDiscovery({
      attemptId: attempt.id,
      stage,
      headSha: headShaOrNull(data.head_sha),
      selectedEntryPath: stringOrNull(data.selected_entry_path),
      sidecarMainPath: stringOrNull(sidecar.sidecar_main_path),
      sidecarWriteDir: stringOrNull(sidecar.sidecar_write_dir),
      result: safeAgentResult(data),
      errorCode: stringOrNull(asRecord(data.error).code),
    });

    if (sidecarStatus === "configured") {
      const entryPath = stringOrNull(data.selected_entry_path);
      const sidecarMainPath = stringOrNull(sidecar.sidecar_main_path);
      const sidecarWriteDir = stringOrNull(sidecar.sidecar_write_dir);
      const headSha = stringOrNull(data.head_sha);
      if (entryPath && sidecarMainPath && sidecarWriteDir && headSha) {
        await completeSetup({
          workspaceId: workspace.id,
          attemptId: attempt.id,
          repositoryId: repo.repositoryId,
          entryPath,
          sidecarMainPath,
          sidecarWriteDir,
          validatedHeadSha: headSha,
        });
        await transitionWorkspaceIntegrationStatus(workspace.id, "ready", null);
        const readyWorkspace = { ...workspace, integration_status: "ready" as const, integration_status_reason: null };
        const welcomeConversation = await ensureOnboardingWelcomeConversation({
          logger: app.log,
          userId: request.user!.id,
          workspace: readyWorkspace,
          requestId,
          setupKind: "existing_ledger",
          repositoryId: repo.repositoryId,
          locale: await getUserLocale(request.user!.id),
        });
        await recordOnboardingUsage(app, {
          requestId,
          userId: request.user!.id,
          workspaceId: workspace.id,
          eventType: "onboarding.discovery.request",
          status: "succeeded",
          metadata: {
            source: "onboarding",
            discovery_status: discoveryStatus,
            setup_status: "completed",
          },
        });
        return { ...data, setup_attempt: updated, welcome_conversation: welcomeConversation };
      }
    }

    await recordOnboardingUsage(app, {
      requestId,
      userId: request.user!.id,
      workspaceId: workspace.id,
      eventType: "onboarding.discovery.request",
      status: "succeeded",
      metadata: {
        source: "onboarding",
        discovery_status: discoveryStatus,
      },
    });
    return { ...data, setup_attempt: updated, welcome_conversation: null };
    },
  );

  app.post<{ Body: SetupBody }>(
    "/onboarding/setup/preview",
    { preHandler: rateLimit("onboardingMutation") },
    async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    if (!isValidSetupBody(request.body)) {
      reply.code(400);
      return { detail: "Invalid setup request", request_id: requestId };
    }
    const context = await setupContext(request.user!.id, requestId, app);
    if (!context.ok) {
      reply.code(context.statusCode);
      return context.body;
    }
    const { workspace, repo } = context;
    const attempt = await getOrCreateActiveSetupAttempt({
      workspaceId: workspace.id,
      repositoryId: repo.repositoryId,
    });
    const setupReq = setupRequest(request.body, repo, request.user!.id, requestId, attempt);
    const result = await dispatchOnboardingSetupPreview(setupReq, {
      logger: app.log,
      requestId,
      userId: request.user!.id,
    });
    const data = asRecord(result.data);
    if (!result.ok) {
      await updateSetupPreview({
        attemptId: attempt.id,
        stage: `${request.body.operation}_preview_failed`,
        headSha: headShaOrNull(data.head_sha),
        selectedEntryPath: stringOrNull(data.entry_path),
        sidecarMainPath: stringOrNull(data.sidecar_main_path),
        sidecarWriteDir: stringOrNull(data.sidecar_write_dir),
        result: safeAgentResult(data),
        errorCode: stringOrNull(data.code),
      });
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
    const updated = await updateSetupPreview({
      attemptId: attempt.id,
      stage: `${request.body.operation}_preview`,
      headSha: headShaOrNull(data.head_sha),
      selectedEntryPath: stringOrNull(data.entry_path),
      sidecarMainPath: stringOrNull(data.sidecar_main_path),
      sidecarWriteDir: stringOrNull(data.sidecar_write_dir),
      result: safeAgentResult(data),
      errorCode: stringOrNull(data.code),
    });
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
    return { ...data, setup_attempt: updated };
    },
  );

  app.post<{ Body: SetupBody }>(
    "/onboarding/setup/confirm",
    { preHandler: rateLimit("onboardingMutation") },
    async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    if (!isValidSetupBody(request.body)) {
      reply.code(400);
      return { detail: "Invalid setup request", request_id: requestId };
    }
    const context = await setupContext(request.user!.id, requestId, app);
    if (!context.ok) {
      reply.code(context.statusCode);
      return context.body;
    }
    const { workspace, repo } = context;
    const attempt = await getOrCreateActiveSetupAttempt({
      workspaceId: workspace.id,
      repositoryId: repo.repositoryId,
    });
    const setupReq = setupRequest(request.body, repo, request.user!.id, requestId, attempt);
    if (setupReq.expected_head_sha === null || setupReq.expected_head_sha === undefined) {
      reply.code(400);
      return { detail: "expected_head_sha is required", request_id: requestId };
    }
    const result = await dispatchOnboardingSetupConfirm(setupReq, {
      logger: app.log,
      requestId,
      userId: request.user!.id,
    });
    const data = asRecord(result.data);
    if (!result.ok) {
      await recordOnboardingUsage(app, {
        requestId,
        userId: request.user!.id,
        workspaceId: workspace.id,
        eventType: "onboarding.setup_confirm.request",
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
    const status = stringOrNull(data.status);
    let welcomeConversation: WelcomeConversation | null = null;
    if (status === "success") {
      const entryPath = requiredString(data.entry_path, "entry_path");
      const sidecarMainPath = requiredString(data.sidecar_main_path, "sidecar_main_path");
      const sidecarWriteDir = requiredString(data.sidecar_write_dir, "sidecar_write_dir");
      const headSha = requiredString(data.head_sha, "head_sha");
      await completeSetup({
        workspaceId: workspace.id,
        attemptId: attempt.id,
        repositoryId: repo.repositoryId,
        entryPath,
        sidecarMainPath,
        sidecarWriteDir,
        validatedHeadSha: headSha,
      });
      await transitionWorkspaceIntegrationStatus(workspace.id, "ready", null);
      const readyWorkspace = { ...workspace, integration_status: "ready" as const, integration_status_reason: null };
      welcomeConversation = await ensureOnboardingWelcomeConversation({
        logger: app.log,
        userId: request.user!.id,
        workspace: readyWorkspace,
        requestId,
        setupKind: request.body.operation === "initialize_ledger" ? "initialized_ledger" : "existing_ledger",
        repositoryId: repo.repositoryId,
        locale: await getUserLocale(request.user!.id),
      });
    } else if (status === "stale") {
      await markSetupAttemptStatus({
        workspaceId: workspace.id,
        status: "stale",
        reason: "stale_repository",
      });
    } else if (status === "validation_failed") {
      await markSetupAttemptStatus({
        workspaceId: workspace.id,
        status: "failed",
        reason: "beancount_check_failed",
      });
      await transitionWorkspaceIntegrationStatus(workspace.id, "failed", "beancount_check_failed")
        .catch(() => undefined);
    }
    await recordOnboardingUsage(app, {
      requestId,
      userId: request.user!.id,
      workspaceId: workspace.id,
      eventType: "onboarding.setup_confirm.request",
      status: status === "success" ? "succeeded" : "failed",
      metadata: {
        source: "onboarding",
        operation: request.body.operation,
        agent_status: status,
      },
    });
    return { ...data, welcome_conversation: welcomeConversation };
    },
  );

  app.post("/onboarding/cancel", { preHandler: rateLimit("onboardingMutation") }, async (request) => {
    const requestId = getOrCreateRequestId(request);
    const workspace = await requireOwnerWorkspace(request.user!.id);
    await markSetupAttemptStatus({
      workspaceId: workspace.id,
      status: "cancelled",
      reason: "user_cancelled",
    });
    await transitionWorkspaceIntegrationStatus(workspace.id, "failed", "user_cancelled")
      .catch(() => undefined);
    return { status: "cancelled", request_id: requestId };
  });
}

async function setupContext(userId: string, requestId: string, app: FastifyInstance) {
  try {
    const workspace = await requireOwnerWorkspace(userId);
    if (!["setting_up", "ready"].includes(workspace.integration_status)) {
      return {
        ok: false as const,
        statusCode: 409,
        body: {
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
    if (!repo) {
      return {
        ok: false as const,
        statusCode: 400,
        body: { detail: "No selected repository is available", request_id: requestId },
      };
    }
    return { ok: true as const, workspace, repo };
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
  body: SetupBody,
  repo: { url: string; token: string },
  userId: string,
  requestId: string,
  attempt: { expected_head_sha: string | null; selected_entry_path: string | null; sidecar_main_path: string | null; sidecar_write_dir: string | null },
): OnboardingSetupRequest {
  return {
    repo: { url: repo.url, token: repo.token },
    user_id: userId,
    request_id: requestId,
    operation: body.operation,
    entry_path: body.entry_path ?? attempt.selected_entry_path,
    sidecar_main_path: body.sidecar_main_path ?? attempt.sidecar_main_path,
    sidecar_write_dir: body.sidecar_write_dir ?? attempt.sidecar_write_dir,
    ledger_title: body.operation === "initialize_ledger" ? body.ledger_title ?? null : null,
    operating_currency: body.operation === "initialize_ledger" ? body.operating_currency ?? null : null,
    expected_head_sha: body.expected_head_sha ?? attempt.expected_head_sha,
  };
}

function stageFromDiscovery(data: Record<string, unknown>): string {
  const status = stringOrNull(data.discovery_status);
  if (status === "clean_repo") return "initialize_available";
  if (status === "one_candidate") {
    const sidecar = asRecord(data.sidecar);
    return stringOrNull(sidecar.status) === "configured"
      ? "entry_confirmation_required"
      : "sidecar_required";
  }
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

function requiredString(value: unknown, field: string): string {
  const result = stringOrNull(value);
  if (!result) throw new Error(`Missing ${field}`);
  return result;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNullableString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

function isSetupOperation(value: unknown): value is SetupBody["operation"] {
  return value === "initialize_ledger" || value === "install_sidecar";
}

function isValidSetupBody(value: unknown): value is SetupBody {
  const body = asRecord(value);
  return isSetupOperation(body.operation)
    && isNullableString(body.entry_path)
    && isNullableString(body.sidecar_main_path)
    && isNullableString(body.sidecar_write_dir)
    && isNullableString(body.ledger_title)
    && isNullableString(body.operating_currency)
    && isNullableString(body.expected_head_sha);
}

export function safeAgentResult(data: Record<string, unknown>): Record<string, unknown> {
  const error = asRecord(data.error);
  return {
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

function setupKindFromAttempt(
  attempt: { preview_result: Record<string, unknown> | null } | null,
): "existing_ledger" | "initialized_ledger" {
  return stringOrNull(attempt?.preview_result?.operation) === "initialize_ledger"
    ? "initialized_ledger"
    : "existing_ledger";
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
