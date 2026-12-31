import { randomBytes } from "node:crypto";
import { z } from "zod";
import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import {
  commitGitHubBinding,
  consumeOnboardingSession,
  createOnboardingSession,
  diagnoseOnboardingSessionFailure,
  failOnboardingSession,
  getGitHubWorkspaceSnapshot,
  resetGitHubBindingForWorkspace,
} from "../db/github.js";
import { requireOwnerWorkspace } from "../db/workspaces.js";
import { requireAuth } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { config } from "../config.js";
import { auth } from "../lib/auth.js";
import {
  getOrCreateRequestId,
  logOperationalEvent,
  requestLogContext,
} from "../lib/logging.js";
import { canStartOnboarding } from "../services/github-state.js";
import {
  buildInstallUrl,
  buildReconnectUrl,
  createOnboardingState,
  fetchInstallationDetails,
  fetchInstallationRepositories,
  hasContentsReadPermission,
  onboardingExpiresAt,
  validateOAuthCode,
} from "../services/github.js";
import { recheckWorkspaceGitHubHealth, shouldRecheckGitHubHealth } from "../services/github-health.js";

interface CallbackQuery {
  state?: string;
  installation_id?: string;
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
    const userId = request.user!.id;
    const { id: workspaceId } = await requireOwnerWorkspace(userId);
    let snapshot = await getGitHubWorkspaceSnapshot(workspaceId, userId);
    if (!snapshot) return bindingMismatch(reply, requestId);
    const { linked } = snapshot;
    // Overview renders the persisted snapshot before its background live check.
    // This option only affects display reads. Token authorization still revalidates.
    if (request.query.recheck !== "false" && canCheckSelection(snapshot.workspace.integration_status, linked)
      && shouldRecheckGitHubHealth(linked.installation.last_check_status, linked.installation.last_checked_at)) {
      await recheckWorkspaceGitHubHealth({
        workspaceId, userId,
        expectedSelection: { installation: linked.installation.id, repository: linked.repository.id },
        logContext: { logger: app.log, requestId, userId, workspaceId },
      });
      snapshot = await getGitHubWorkspaceSnapshot(workspaceId, userId);
      if (!snapshot) return bindingMismatch(reply, requestId);
    }
    logOperationalEvent(app.log, "debug", "github.status.read", {
      ...requestLogContext(request, requestId),
      user_id: userId,
      workspace_id: workspaceId,
      integration_status: snapshot.workspace.integration_status,
      integration_status_reason: snapshot.workspace.integration_status_reason,
    });
    return statusResponse(snapshot, csrfToken);
  });

  app.post("/github/recheck", { preHandler: [requireAuth, rateLimit("githubRecheck")] }, async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    if (!checkGitHubBrowserMutation(request, reply)) return;
    const userId = request.user!.id;
    const { id: workspaceId } = await requireOwnerWorkspace(userId);
    const snapshot = await getGitHubWorkspaceSnapshot(workspaceId, userId);
    if (!snapshot) return bindingMismatch(reply, requestId);
    const { linked } = snapshot;
    if (!canCheckSelection(snapshot.workspace.integration_status, linked)) {
      return reply.code(409).send({ detail: "No selected GitHub repository is available to check.", code: "github_repository_unavailable", request_id: requestId });
    }
    await recheckWorkspaceGitHubHealth({
      workspaceId, userId,
      expectedSelection: { installation: linked.installation.id, repository: linked.repository.id },
      logContext: { logger: app.log, requestId, userId, workspaceId },
    });
    const refreshed = await getGitHubWorkspaceSnapshot(workspaceId, userId);
    if (!refreshed) return bindingMismatch(reply, requestId);
    return statusResponse(refreshed, readCsrfCookie(request));
  });

  app.post("/github/reset", { preHandler: [requireAuth, rateLimit("githubRecheck")] }, async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    if (!checkGitHubBrowserMutation(request, reply)) return;
    const userId = request.user!.id;
    const workspace = await requireOwnerWorkspace(userId);
    const input = z.strictObject({ access_id: z.string().regex(/^[a-f0-9]{64}$/) }).safeParse(request.body);
    if (!input.success) return bindingMismatch(reply, requestId);
    const result = await resetGitHubBindingForWorkspace(workspace.id, userId, input.data.access_id);
    if (!result) return bindingMismatch(reply, requestId);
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
    const workspace = await requireOwnerWorkspace(userId);
    logOperationalEvent(app.log, "info", "github.connect.start", {
      ...requestLogContext(request, requestId),
      user_id: userId,
      workspace_id: workspace.id,
      integration_status: workspace.integration_status,
    });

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

    const started = await createOnboardingSession({
      workspaceId: workspace.id,
      userId,
      state,
      expiresAt: onboardingExpiresAt(),
    });
    if (!started) return connectError(reply, 409, "github_onboarding_invalid_status", requestId);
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

      if (!state) return redirect(reply, frontendRedirect("failed", "missing_callback_parameters", requestId));

      // Invalid, cross-owner, replayed or superseded redirects never mutate
      // the current workspace or a different browser's onboarding session.
      const owner = { state, userId, workspaceId: workspace.id };
      const session = await consumeOnboardingSession(owner);
      if (!session) {
        const reason = await diagnoseOnboardingSessionFailure(owner);
        logOperationalEvent(app.log, "warn", "github.callback.invalid_state", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          workspace_id: workspace.id,
          installation_id: installationId,
          reason,
        });
        return redirect(reply, frontendRedirect("failed", reason, requestId));
      }

      try {
        const reconnect = session.state.startsWith("reconnect:");
        if (!reconnect && !installationId) throw new Error("missing_callback_parameters");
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
        const oauth = await validateOAuthCode(
          request.query.code, session, reconnect ? null : installationId, logContext,
        );
        installationId = oauth.installationId;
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
        if (!hasContentsReadPermission(installation.permissions)) {
          throw new Error("missing_contents_read_permission");
        }

        logOperationalEvent(app.log, "info", "github.callback.installation_verified", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          workspace_id: workspace.id,
          installation_id: installationId,
          target_type: installation.targetType,
          repository_selection: installation.repositorySelection,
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

        const userPermission = oauth.visible.get(repositories[0].repoId);
        if (!userPermission) throw new Error("no_authorized_repositories");
        await commitGitHubBinding(session, {
          verificationId: oauth.verificationId, githubUserId: oauth.githubUserId,
          userPermission, installation, repository: repositories[0],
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
        await failOnboardingSession(session, reason);
        logOperationalEvent(app.log, failureLogLevel(reason), "github.callback.failed", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          workspace_id: workspace.id,
          installation_id: installationId,
          reason,
        });
        return redirect(reply, frontendRedirect("failed", reason, requestId));
      }
    },
  );
}

type Snapshot = NonNullable<Awaited<ReturnType<typeof getGitHubWorkspaceSnapshot>>>;
type Selection = Snapshot["linked"];

function bindingMismatch(reply: FastifyReply, requestId: string) {
  return reply.code(409).send({ code: "BINDING_MISMATCH", request_id: requestId });
}

function statusResponse({ workspace, linked, accessId, reserved }: Snapshot, csrfToken: string | null) {
  return {
    workspace, access_id: accessId,
    repository: linked ? {
      id: linked.repository.id,
      full_name: linked.repository.full_name,
      reserved,
      default_branch: linked.repository.default_branch,
    } : null,
    ledger_snapshot: linked ? {
      setup_status: linked.ledger.setupStatus,
      entry_path: linked.ledger.beancountEntryPath,
      sidecar_main_path: linked.ledger.sidecarMainPath,
      sidecar_write_dir: linked.ledger.sidecarWriteDir,
      validation_status: linked.ledger.validationStatus,
      validated_revision: linked.ledger.validatedHeadSha,
      validated_at: linked.ledger.validatedAt?.toISOString() ?? null,
    } : null,
    github_check: linked ? {
      status: linked.installation.last_check_status,
      checked_at: linked.installation.last_checked_at?.toISOString() ?? null,
      reason_code: linked.installation.last_check_reason,
    } : { status: "unchecked", checked_at: null, reason_code: null },
    manage_url: linked ? installationManagementUrl(linked.installation) : null,
    csrf_token: csrfToken,
  };
}


function canCheckSelection(status: string, linked: Selection): linked is NonNullable<Selection> {
  return ["ready", "setting_up", "suspended", "revoked"].includes(status)
    && linked !== null && linked.repository.enabled_status !== "disabled";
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

// Database and SDK exceptions can contain private parameters. Only return
// known public reasons in redirects, persisted status and operational events.
function safeReason(error: unknown): string {
  if (!(error instanceof Error)) return "github_onboarding_failed";
  switch (error.message) {
    case "GITHUB_APP_INSTALL_URL is not configured": return "github_app_install_url_not_configured";
    case "GitHub OAuth client configuration is incomplete": return "github_oauth_configuration_missing";
    case "missing_contents_read_permission":
    case "github_user_cannot_access_installation":
    case "github_installation_list_limit_exceeded":
    case "github_repository_list_limit_exceeded":
    case "github_oauth_exchange_failed":
    case "missing_callback_parameters":
    case "missing_oauth_code":
    case "no_existing_installation":
    case "multiple_existing_installations":
    case "spoofed_installation_id":
    case "installation_suspended":
    case "no_authorized_repositories":
    case "select_exactly_one_repository":
    case "github_repository_in_use":
    case "expired_onboarding_state":
      return error.message;
    default: return "github_onboarding_failed";
  }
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

function failureLogLevel(reason: string): "warn" | "error" {
  return [
    "missing_oauth_code",
    "spoofed_installation_id",
    "installation_suspended",
    "missing_contents_read_permission",
    "no_authorized_repositories",
    "select_exactly_one_repository",
    "github_user_cannot_access_installation",
    "github_repository_in_use",
    "expired_onboarding_state",
  ].includes(reason) ? "warn" : "error";
}
