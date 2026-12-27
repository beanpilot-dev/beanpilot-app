import { randomBytes } from "node:crypto";
import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import {
  consumeOnboardingSession,
  countActiveOnboardingSessionsForWorkspace,
  createOnboardingSession,
  diagnoseOnboardingSessionFailure,
  expireOnboardingSession,
  expireOnboardingSessionsForWorkspace,
  getEnabledRepositoryForWorkspace,
  getSelectedRepositoryForWorkspace,
  markActiveOnboardingSessionsFailedForWorkspace,
  markOnboardingSessionFailed,
  recordInstallationHealthCheck,
  recordSelectedRepositoryAccess,
  replaceRepositories,
  resetGitHubBindingForWorkspace,
  upsertInstallation,
} from "../db/github.js";
import {
  requireOwnerWorkspace,
  transitionWorkspaceIntegrationStatus,
} from "../db/workspaces.js";
import {
  ensureLedgerConfig,
  getActiveSetupAttempt,
  getOrCreateActiveSetupAttempt,
  getLedgerConfig,
} from "../db/onboarding.js";
import { requireAuth } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { config } from "../config.js";
import { auth } from "../lib/auth.js";
import {
  getOrCreateRequestId,
  logOperationalEvent,
  requestLogContext,
  safeError,
  toReasonCode,
} from "../lib/logging.js";
import { canStartOnboarding } from "../services/github-state.js";
import {
  buildInstallUrl,
  buildReconnectUrl,
  createOnboardingState,
  fetchInstallationDetails,
  fetchInstallationRepositories,
  hasContentsWritePermission,
  onboardingExpiresAt,
  validateOAuthCode,
} from "../services/github.js";
import { recheckWorkspaceGitHubHealth, shouldRecheckGitHubHealth } from "../services/github-health.js";

interface CallbackQuery {
  state?: string;
  installation_id?: string;
  setup_action?: string;
  code?: string;
}

interface ConnectError {
  status: "error";
  code: string;
  message: string;
  retryable: boolean;
  request_id: string;
}

export default async function githubRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { recheck?: string } }>("/github/status", { preHandler: requireAuth }, async (request, reply) => {
    const requestId = getOrCreateRequestId(request);
    const csrfToken = readCsrfCookie(request) ?? randomBytes(32).toString("base64url");
    const secure = config.frontendUrl.startsWith("https:") ? "; Secure" : "";
    reply.header("Set-Cookie", `mcp_csrf=${encodeURIComponent(csrfToken)}; Path=/; SameSite=Lax${secure}`);
    const workspace = await requireOwnerWorkspace(request.user!.id);
    const linked = await getSelectedRepositoryForWorkspace(workspace.id);
    // Overview renders the persisted snapshot before its background live check.
    // This option only affects display reads; token authorization still revalidates.
    if (request.query.recheck !== "false" && workspace.integration_status !== "not_connected" && linked && shouldRecheckGitHubHealth(
      linked.installation.last_check_status,
      linked.installation.last_checked_at,
    )) {
      await recheckWorkspaceGitHubHealth({
        workspaceId: workspace.id,
        userId: request.user!.id,
        logContext: { logger: app.log, requestId, userId: request.user!.id, workspaceId: workspace.id },
      });
    }
    const refreshedWorkspace = await requireOwnerWorkspace(request.user!.id);
    const refreshedLinked = linked ? await getSelectedRepositoryForWorkspace(workspace.id) : null;
    const ledger = refreshedLinked ? await getLedgerConfig(workspace.id) : null;
    logOperationalEvent(app.log, "debug", "github.status.read", {
      ...requestLogContext(request, requestId),
      user_id: request.user!.id,
      workspace_id: workspace.id,
      integration_status: refreshedWorkspace.integration_status,
      integration_status_reason: refreshedWorkspace.integration_status_reason,
    });
    return {
      workspace: {
        id: refreshedWorkspace.id,
        name: refreshedWorkspace.name,
        integration_status: refreshedWorkspace.integration_status,
        integration_status_reason: refreshedWorkspace.integration_status_reason,
      },
      repository: refreshedLinked ? {
        id: refreshedLinked.repository.id,
        full_name: refreshedLinked.repository.full_name,
        default_branch: refreshedLinked.repository.default_branch,
      } : null,
      ledger_snapshot: refreshedLinked && ledger ? {
        setup_status: ledger.setup_status,
        entry_path: ledger.beancount_entry_path,
        sidecar_main_path: ledger.sidecar_main_path,
        sidecar_write_dir: ledger.sidecar_write_dir,
        validation_status: ledger.validation_status,
        validated_revision: ledger.validated_head_sha,
        validated_at: ledger.validated_at?.toISOString() ?? null,
      } : null,
      github_check: refreshedLinked ? {
        status: refreshedLinked.installation.last_check_status,
        checked_at: refreshedLinked.installation.last_checked_at?.toISOString() ?? null,
        reason_code: refreshedLinked.installation.last_check_reason,
      } : { status: "unchecked", checked_at: null, reason_code: null },
      manage_url: refreshedLinked ? installationManagementUrl(refreshedLinked.installation) : null,
      csrf_token: csrfToken,
    };
  });

  app.post("/github/recheck", { preHandler: [requireAuth, rateLimit("githubRecheck")] }, async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    if (!checkGitHubBrowserMutation(request, reply)) return;
    const userId = request.user!.id;
    const workspace = await requireOwnerWorkspace(userId);
    const linked = await getSelectedRepositoryForWorkspace(workspace.id);
    if (!linked) {
      return reply.code(409).send({ detail: "No selected GitHub repository is available to check.", code: "github_repository_unavailable", request_id: requestId });
    }
    await recheckWorkspaceGitHubHealth({
      workspaceId: workspace.id,
      userId,
      logContext: { logger: app.log, requestId, userId, workspaceId: workspace.id },
    });
    const refreshed = await requireOwnerWorkspace(userId);
    const refreshedLinked = await getSelectedRepositoryForWorkspace(workspace.id);
    const ledger = refreshedLinked ? await getLedgerConfig(workspace.id) : null;
    return {
      workspace: {
        id: refreshed.id,
        name: refreshed.name,
        integration_status: refreshed.integration_status,
        integration_status_reason: refreshed.integration_status_reason,
      },
      repository: refreshedLinked ? {
        id: refreshedLinked.repository.id,
        full_name: refreshedLinked.repository.full_name,
        default_branch: refreshedLinked.repository.default_branch,
      } : null,
      ledger_snapshot: refreshedLinked && ledger ? {
        setup_status: ledger.setup_status,
        entry_path: ledger.beancount_entry_path,
        sidecar_main_path: ledger.sidecar_main_path,
        sidecar_write_dir: ledger.sidecar_write_dir,
        validation_status: ledger.validation_status,
        validated_revision: ledger.validated_head_sha,
        validated_at: ledger.validated_at?.toISOString() ?? null,
      } : null,
      github_check: refreshedLinked ? {
        status: refreshedLinked.installation.last_check_status,
        checked_at: refreshedLinked.installation.last_checked_at?.toISOString() ?? null,
        reason_code: refreshedLinked.installation.last_check_reason,
    } : { status: "unchecked", checked_at: null, reason_code: null },
      manage_url: refreshedLinked ? installationManagementUrl(refreshedLinked.installation) : null,
      csrf_token: readCsrfCookie(request),
    };
  });

  app.post("/github/reset", { preHandler: [requireAuth, rateLimit("githubRecheck")] }, async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    if (!checkGitHubBrowserMutation(request, reply)) return;
    const userId = request.user!.id;
    const workspace = await requireOwnerWorkspace(userId);
    const result = await resetGitHubBindingForWorkspace(workspace.id);
    logOperationalEvent(app.log, "info", "github.connection.reset", {
      ...requestLogContext(request, requestId),
      user_id: userId,
      workspace_id: workspace.id,
      revoked_mcp_connections: result.revokedConnections,
    });
    return { reset: true, request_id: requestId };
  });

  app.get<{ Querystring: { mode?: string } }>("/github/connect", { preHandler: requireAuth }, async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    if (request.query.mode !== undefined && request.query.mode !== "install" && request.query.mode !== "reconnect") {
      return connectError(reply, 400, "github_connect_invalid_mode", requestId);
    }
    const userId = request.user!.id;
    let workspace = await requireOwnerWorkspace(userId);
    logOperationalEvent(app.log, "info", "github.connect.start", {
      ...requestLogContext(request, requestId),
      user_id: userId,
      workspace_id: workspace.id,
      integration_status: workspace.integration_status,
    });

    if (workspace.integration_status === "installing") {
      const expiredSessions = await expireOnboardingSessionsForWorkspace(workspace.id);
      const reason = expiredSessions > 0
        ? "onboarding_session_expired"
        : "onboarding_retry_requested";
      const failedSessions = await markActiveOnboardingSessionsFailedForWorkspace(workspace.id);
      logOperationalEvent(app.log, "warn", "github.connect.installing_retry", {
        ...requestLogContext(request, requestId),
        user_id: userId,
        workspace_id: workspace.id,
        expired_sessions: expiredSessions,
        failed_sessions: failedSessions,
        reason,
      });
      workspace = await transitionWorkspaceIntegrationStatus(
        workspace.id,
        "failed",
        reason,
      );
    }

    const jsonResponse = wantsJsonResponse(request);

    if (!canStartOnboarding(workspace.integration_status)) {
      const code = "github_onboarding_invalid_status";
      logOperationalEvent(app.log, "warn", "github.connect.invalid_status", {
        ...requestLogContext(request, requestId),
        user_id: userId,
        workspace_id: workspace.id,
        integration_status: workspace.integration_status,
      });
      return connectError(reply, 409, code, requestId);
    }

    const reconnect = request.query.mode === "reconnect";
    const state = `${reconnect ? "reconnect:" : ""}${createOnboardingState()}`;
    let installUrl: string;
    try {
      installUrl = reconnect ? buildReconnectUrl(state) : buildInstallUrl(state);
    } catch (error) {
      const code = safeReason(error);
      logOperationalEvent(app.log, "error", "github.connect.config_failed", {
        ...requestLogContext(request, requestId),
        user_id: userId,
        workspace_id: workspace.id,
        reason: code,
      });
      return connectError(reply, 500, code, requestId);
    }

    await createOnboardingSession({
      workspaceId: workspace.id,
      userId,
      state,
      expiresAt: onboardingExpiresAt(),
    });
    await transitionWorkspaceIntegrationStatus(workspace.id, "installing", null);
    logOperationalEvent(app.log, "info", "github.connect.redirect", {
      ...requestLogContext(request, requestId),
      user_id: userId,
      workspace_id: workspace.id,
      integration_status: "installing",
    });

    if (jsonResponse) {
      return reply.send({
        status: "redirect",
        redirect_url: installUrl,
        request_id: requestId,
      });
    }
    return redirect(reply, installUrl);
  });

  app.get<{ Querystring: CallbackQuery }>(
    "/github/callback",
    async (request, reply) => {
      const requestId = getOrCreateRequestId(request, reply);
      logOperationalEvent(app.log, "info", "github.callback.received", {
        ...requestLogContext(request, requestId),
        has_state: Boolean(request.query.state),
        has_code: Boolean(request.query.code),
        has_installation_id: Boolean(request.query.installation_id),
        setup_action: request.query.setup_action ?? null,
      });
      const callbackSession = await auth.api.getSession({
        headers: fromNodeHeaders(request.headers) as Headers,
      });
      if (!callbackSession) {
        const reason = request.headers.cookie
          ? "callback_cookie_invalid_or_host_mismatch"
          : "callback_cookie_missing";
        logOperationalEvent(app.log, "warn", "github.callback.unauthorized", {
          ...requestLogContext(request, requestId),
          reason,
          has_cookie: Boolean(request.headers.cookie),
        });
        return redirect(reply, frontendRedirect("failed", reason, requestId));
      }

      const userId = callbackSession.user.id;
      const workspace = await requireOwnerWorkspace(userId);
      const state = request.query.state;
      let installationId = parseInstallationId(request.query.installation_id);

      if (!state) {
        logOperationalEvent(app.log, "warn", "github.callback.missing_state", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          workspace_id: workspace.id,
          installation_id: installationId,
        });
        const staleRedirect = await redirectMalformedCallbackIfWorkspaceProgressed(
          app,
          reply,
          request,
          requestId,
          userId,
          workspace.id,
          installationId,
          "missing_callback_parameters",
        );
        if (staleRedirect) {
          return staleRedirect;
        }
        return failWorkspaceAndRedirect(
          app,
          reply,
          request,
          requestId,
          workspace.id,
          "missing_callback_parameters",
        );
      }
      if (!installationId && !state.startsWith("reconnect:")) {
        const reason = await diagnoseOnboardingSessionFailure({
          state,
          userId,
          workspaceId: workspace.id,
        });
        const staleRedirect = await redirectStaleCallbackIfSuperseded(
          app,
          reply,
          request,
          requestId,
          userId,
          workspace.id,
          installationId,
          reason,
        );
        if (staleRedirect) {
          return staleRedirect;
        }
        await markOnboardingSessionFailed(state);
        logOperationalEvent(app.log, "warn", "github.callback.missing_installation_id", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          workspace_id: workspace.id,
        });
        return failWorkspaceAndRedirect(
          app,
          reply,
          request,
          requestId,
          workspace.id,
          "missing_callback_parameters",
        );
      }

      await expireOnboardingSession(state);
      const session = await consumeOnboardingSession({
        state,
        userId,
        workspaceId: workspace.id,
      });
      if (!session) {
        const reason = await diagnoseOnboardingSessionFailure({
          state,
          userId,
          workspaceId: workspace.id,
        });
        logOperationalEvent(app.log, "warn", "github.callback.invalid_state", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          workspace_id: workspace.id,
          installation_id: installationId,
          reason,
        });
        const staleRedirect = await redirectStaleCallbackIfSuperseded(
          app,
          reply,
          request,
          requestId,
          userId,
          workspace.id,
          installationId,
          reason,
        );
        if (staleRedirect) {
          return staleRedirect;
        }
        return failWorkspaceAndRedirect(
          app,
          reply,
          request,
          requestId,
          workspace.id,
          reason,
        );
      }

      try {
        await transitionWorkspaceIntegrationStatus(workspace.id, "installed_unverified", null);
        logOperationalEvent(app.log, "info", "github.callback.status_transition", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          workspace_id: workspace.id,
          installation_id: installationId,
          integration_status: "installed_unverified",
        });

        if (!request.query.code) {
          throw new Error("missing_oauth_code");
        }
        const logContext = {
          logger: app.log,
          requestId,
          userId,
          workspaceId: workspace.id,
        };
        // Mode is trusted only after consuming the owner/workspace-bound session.
        // Recovery resolves the ID from GitHub, ignoring any browser-supplied ID.
        installationId = await validateOAuthCode(
          request.query.code, userId, session.state.startsWith("reconnect:") ? null : installationId, logContext,
        );
        logOperationalEvent(app.log, "info", "github.callback.oauth_verified", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          workspace_id: workspace.id,
          installation_id: installationId,
        });

        const installation = await fetchInstallationDetails(installationId, logContext);
        if (installation.id !== installationId) {
          throw new Error("spoofed_installation_id");
        }
        if (installation.status !== "active") {
          throw new Error("installation_suspended");
        }
        if (!hasContentsWritePermission(installation.permissions)) {
          throw new Error("missing_contents_write_permission");
        }

        await transitionWorkspaceIntegrationStatus(workspace.id, "installed_verified", null);
        logOperationalEvent(app.log, "info", "github.callback.installation_verified", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          workspace_id: workspace.id,
          installation_id: installationId,
          target_type: installation.targetType,
          repository_selection: installation.repositorySelection,
          integration_status: "installed_verified",
        });

        const repositories = await fetchInstallationRepositories(installationId, logContext);
        logOperationalEvent(app.log, "info", "github.callback.repositories_loaded", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          workspace_id: workspace.id,
          installation_id: installationId,
          repository_count: repositories.length,
        });
        if (repositories.length === 0) {
          throw new Error("no_authorized_repositories");
        }
        if (repositories.length > 1) {
          throw new Error("select_exactly_one_repository");
        }

        const installationRow = await upsertInstallation({
          workspaceId: workspace.id,
          installationId,
          githubAccountId: installation.account.id,
          githubAccountLogin: installation.account.login,
          targetType: installation.targetType,
          repositorySelection: installation.repositorySelection,
          permissions: installation.permissions,
          status: "active",
          suspendedAt: installation.suspendedAt,
        });

        await transitionWorkspaceIntegrationStatus(workspace.id, "repos_selected", null);
        logOperationalEvent(app.log, "info", "github.callback.status_transition", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          workspace_id: workspace.id,
          installation_id: installationId,
          integration_status: "repos_selected",
          repository_count: repositories.length,
        });

        const repositoryRows = await replaceRepositories({
          workspaceId: workspace.id,
          installationRowId: installationRow.id,
          repositories: repositories.map((repo) => ({
            ...repo,
            enabled: true,
          })),
        });

        await transitionWorkspaceIntegrationStatus(workspace.id, "setting_up", null);
        const selectedRepository = repositoryRows.find((repo) => repo.enabled_status === "enabled");
        if (!selectedRepository) {
          throw new Error("enabled_repository_missing");
        }
        await ensureLedgerConfig({
          workspaceId: workspace.id,
          repositoryId: selectedRepository.id,
        });
        await getOrCreateActiveSetupAttempt({
          workspaceId: workspace.id,
          repositoryId: selectedRepository.id,
        });
        logOperationalEvent(app.log, "info", "github.callback.setting_up", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          workspace_id: workspace.id,
          installation_id: installationId,
          integration_status: "setting_up",
        });

        return redirect(reply, frontendRedirect("setting_up", "repository_selected", requestId));
      } catch (error) {
        const reason = safeReason(error);
        await markOnboardingSessionFailed(state);
        const staleRedirect = await redirectCallbackFailureIfSuperseded(
          app,
          reply,
          request,
          requestId,
          userId,
          workspace.id,
          installationId,
          reason,
        );
        if (staleRedirect) {
          return staleRedirect;
        }
        await transitionWorkspaceIntegrationStatus(workspace.id, "failed", reason).catch(() => undefined);
        logOperationalEvent(app.log, failureLogLevel(reason), "github.callback.failed", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          workspace_id: workspace.id,
          installation_id: installationId,
          ...safeError(error),
        });
        return redirect(reply, frontendRedirect("failed", reason, requestId));
      }
    },
  );
}

function parseInstallationId(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

function redirect(reply: FastifyReply, url: string) {
  return reply.code(302).header("Location", url).send();
}

function wantsJsonResponse(request: FastifyRequest): boolean {
  return String(request.headers.accept ?? "").includes("application/json");
}

function connectError(reply: FastifyReply, statusCode: number, code: string, requestId: string) {
  const body: ConnectError = {
    status: "error",
    code,
    message: connectErrorMessage(code),
    retryable: connectErrorRetryable(code),
    request_id: requestId,
  };
  return reply.code(statusCode).send(body);
}

function connectErrorMessage(code: string): string {
  switch (code) {
    case "github_onboarding_invalid_status":
      return "GitHub onboarding cannot be started from the current workspace state.";
    case "github_app_install_url_missing":
    case "github_app_install_url_is_not_configured":
    case "github_app_install_url_not_configured":
      return "GitHub App installation is not configured for this environment.";
    default:
      if (code.includes("github_app_install_url") || code.includes("install_url")) {
        return "GitHub App installation is not configured for this environment.";
      }
      return "GitHub onboarding could not start.";
  }
}

function connectErrorRetryable(code: string): boolean {
  return [
    "onboarding_session_expired",
    "onboarding_retry_requested",
    "failed_onboarding_state",
  ].includes(code);
}

function frontendRedirect(status: "setting_up" | "failed", reason: string, requestId: string): string {
  const url = new URL(config.frontendUrl);
  url.pathname = "/onboarding";
  url.searchParams.set("onboarding_status", status);
  url.searchParams.set("onboarding_reason", reason);
  url.searchParams.set("request_id", requestId);
  return url.toString();
}

async function redirectStaleCallbackIfSuperseded(
  app: FastifyInstance,
  reply: FastifyReply,
  request: FastifyRequest,
  requestId: string,
  userId: string,
  workspaceId: string,
  installationId: number | null,
  reason: string,
) {
  if (!isStaleOnboardingStateReason(reason)) {
    return null;
  }

  const currentWorkspace = await requireOwnerWorkspace(userId);
  const activeSessions = await countActiveOnboardingSessionsForWorkspace(workspaceId);
  if (currentWorkspace.integration_status === "installing" && activeSessions === 0) {
    return null;
  }

  logOperationalEvent(app.log, "warn", "github.callback.superseded_state", {
    ...requestLogContext(request, requestId),
    user_id: userId,
    workspace_id: workspaceId,
    installation_id: installationId,
    reason,
    active_sessions: activeSessions,
    integration_status: currentWorkspace.integration_status,
  });
  return redirect(reply, frontendRedirect("failed", reason, requestId));
}

async function redirectMalformedCallbackIfWorkspaceProgressed(
  app: FastifyInstance,
  reply: FastifyReply,
  request: FastifyRequest,
  requestId: string,
  userId: string,
  workspaceId: string,
  installationId: number | null,
  reason: string,
) {
  const currentWorkspace = await requireOwnerWorkspace(userId);
  const activeSessions = await countActiveOnboardingSessionsForWorkspace(workspaceId);
  if (activeSessions === 0 && !isOnboardingProgressStatus(currentWorkspace.integration_status)) {
    return null;
  }

  logOperationalEvent(app.log, "warn", "github.callback.superseded_malformed", {
    ...requestLogContext(request, requestId),
    user_id: userId,
    workspace_id: workspaceId,
    installation_id: installationId,
    reason,
    active_sessions: activeSessions,
    integration_status: currentWorkspace.integration_status,
  });
  return redirect(reply, frontendRedirect("failed", reason, requestId));
}

async function redirectCallbackFailureIfSuperseded(
  app: FastifyInstance,
  reply: FastifyReply,
  request: FastifyRequest,
  requestId: string,
  userId: string,
  workspaceId: string,
  installationId: number | null,
  reason: string,
) {
  const currentWorkspace = await requireOwnerWorkspace(userId);
  const activeSessions = await countActiveOnboardingSessionsForWorkspace(workspaceId);
  const activeSetupAttempt = currentWorkspace.integration_status === "setting_up"
    ? await getActiveSetupAttempt(workspaceId)
    : null;
  const initializedSetup = currentWorkspace.integration_status === "setting_up"
    && Boolean(activeSetupAttempt);
  if (activeSessions === 0 && !initializedSetup && currentWorkspace.integration_status !== "ready") {
    return null;
  }

  logOperationalEvent(app.log, "warn", "github.callback.superseded_failure", {
    ...requestLogContext(request, requestId),
    user_id: userId,
    workspace_id: workspaceId,
    installation_id: installationId,
    reason,
    active_sessions: activeSessions,
    has_active_setup_attempt: initializedSetup,
    integration_status: currentWorkspace.integration_status,
  });
  return redirect(reply, frontendRedirect("failed", reason, requestId));
}

async function failWorkspaceAndRedirect(
  app: FastifyInstance,
  reply: FastifyReply,
  request: FastifyRequest,
  requestId: string,
  workspaceId: string,
  reason: string,
) {
  await transitionWorkspaceIntegrationStatus(workspaceId, "failed", reason).catch(() => undefined);
  logOperationalEvent(app.log, "warn", "github.callback.failed", {
    ...requestLogContext(request, requestId),
    workspace_id: workspaceId,
    reason,
  });
  return redirect(reply, frontendRedirect("failed", reason, requestId));
}

function safeReason(error: unknown): string {
  if (!(error instanceof Error)) {
    return "github_onboarding_failed";
  }

  const knownReasons = new Set([
    "missing_contents_write_permission",
    "github_user_cannot_access_installation",
    "github_installation_list_limit_exceeded",
  ]);
  return knownReasons.has(error.message) ? error.message : toReasonCode(error.message) || "github_onboarding_failed";
}

function checkGitHubBrowserMutation(request: FastifyRequest, reply: FastifyReply): boolean {
  const origin = request.headers.origin;
  if (!origin || !config.browserOrigins.has(origin) || request.headers["sec-fetch-site"] === "cross-site") {
    reply.code(403).send({ detail: "Browser origin is not trusted", code: "csrf_origin_invalid" });
    return false;
  }

  const cookie = readCsrfCookie(request);
  const header = request.headers["x-csrf-token"];
  if (!cookie || cookie.length < 20 || typeof header !== "string" || cookie !== header) {
    reply.code(403).send({ detail: "CSRF validation failed", code: "csrf_token_invalid" });
    return false;
  }
  return true;
}

function readCsrfCookie(request: FastifyRequest): string | null {
  const value = request.headers.cookie?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("mcp_csrf="))
    ?.slice("mcp_csrf=".length);
  try { return value ? decodeURIComponent(value) : null; } catch { return null; }
}

function installationManagementUrl(installation: {
  installation_id: number;
  target_type: string;
  github_account_login: string;
}): string | null {
  const account = encodeURIComponent(installation.github_account_login);
  if (!account || !Number.isSafeInteger(installation.installation_id) || installation.installation_id <= 0) return null;
  if (installation.target_type === "Organization") {
    return `https://github.com/organizations/${account}/settings/installations/${installation.installation_id}`;
  }
  if (installation.target_type === "User") {
    return `https://github.com/settings/installations/${installation.installation_id}`;
  }
  return null;
}

function isStaleOnboardingStateReason(reason: string): boolean {
  return [
    "expired_onboarding_state",
    "failed_onboarding_state",
    "replayed_onboarding_state",
  ].includes(reason);
}

function isOnboardingProgressStatus(status: string): boolean {
  return [
    "installed_unverified",
    "installed_verified",
    "repos_selected",
    "setting_up",
    "ready",
  ].includes(status);
}

function failureLogLevel(reason: string): "warn" | "error" {
  return [
    "missing_oauth_code",
    "spoofed_installation_id",
    "installation_suspended",
    "missing_contents_write_permission",
    "no_authorized_repositories",
    "select_exactly_one_repository",
    "github_user_cannot_access_installation",
  ].includes(reason) ? "warn" : "error";
}
