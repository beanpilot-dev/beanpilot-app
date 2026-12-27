import { createSign, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { FastifyBaseLogger } from "fastify";
import { config } from "../config.js";
import {
  getEnabledRepositoryForWorkspace,
  getRepositoryAuthorizationRevision,
  upsertGitHubIdentity,
} from "../db/github.js";
import { logOperationalEvent, toReasonCode } from "../lib/logging.js";

import { ScopedTokenCache } from "./scoped-token-cache.js";
const executionTokens = new ScopedTokenCache();
export function invalidateExecutionToken(token: string): void { executionTokens.invalidateToken(token); }

const GITHUB_API = "https://api.github.com";

export interface GitHubOAuthIdentity {
  githubUserId: number;
  login: string;
  avatarUrl: string | null;
  scope: string | null;
}

export interface GitHubInstallationDetails {
  id: number;
  account: {
    id: number;
    login: string;
  };
  targetType: string;
  repositorySelection: string;
  permissions: Record<string, unknown>;
  status: "active" | "suspended";
  suspendedAt: Date | null;
}

export interface GitHubRepositoryDetails {
  repoId: number;
  fullName: string;
  owner: string;
  defaultBranch: string | null;
  private: boolean;
}

export type GitHubHealthResult = {
  status: "healthy" | "app_removed" | "suspended" | "repository_access_removed" | "unavailable";
  reasonCode: string | null;
};

export function classifyGitHubHealthFailure(statusCode: number | null): GitHubHealthResult {
  if (statusCode === 404) return { status: "app_removed", reasonCode: "installation_not_found" };
  return {
    status: "unavailable",
    reasonCode: statusCode === 401 || statusCode === 403 ? "github_authorization_unavailable" : "github_api_unavailable",
  };
}

export interface GitHubLogContext {
  logger?: FastifyBaseLogger;
  requestId?: string;
  userId?: string;
  workspaceId?: string;
}

class GitHubApiError extends Error {
  readonly statusCode: number;
  readonly reason: string;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = "GitHubApiError";
    this.statusCode = statusCode;
    this.reason = toReasonCode(message);
  }
}

export function createOnboardingState(): string {
  return randomBytes(32).toString("base64url");
}

export function onboardingExpiresAt(): Date {
  return new Date(Date.now() + 10 * 60 * 1000);
}

export function buildInstallUrl(state: string): string {
  if (!config.githubAppInstallUrl) {
    throw new Error("GITHUB_APP_INSTALL_URL is not configured");
  }

  const url = new URL(config.githubAppInstallUrl);
  url.searchParams.set("state", state);
  return url.toString();
}

/** OAuth recovery skips GitHub's installation settings page for existing installs. */
export function buildReconnectUrl(state: string): string {
  if (!config.githubAppClientId || !config.githubAppClientSecret || !config.githubAppId) {
    throw new Error("GitHub OAuth client configuration is incomplete");
  }
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", config.githubAppClientId);
  url.searchParams.set("state", state);
  return url.toString();
}

export function selectUserInstallation(installationIds: number[], requestedId: number | null): number {
  if (requestedId !== null) {
    if (!installationIds.includes(requestedId)) throw new Error("github_user_cannot_access_installation");
    return requestedId;
  }
  if (installationIds.length === 0) throw new Error("no_existing_installation");
  if (installationIds.length > 1) throw new Error("multiple_existing_installations");
  return installationIds[0]!;
}

export async function validateOAuthCode(
  code: string,
  userId: string,
  installationId: number | null,
  logContext: GitHubLogContext = {},
): Promise<number> {
  if (!config.githubAppClientId || !config.githubAppClientSecret) {
    throw new Error("GitHub OAuth client configuration is incomplete");
  }

  logGitHub(logContext, "debug", "github.oauth.exchange.start", {
    user_id: userId,
    installation_id: installationId,
  });
  const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "beanpilot-srv",
    },
    body: JSON.stringify({
      client_id: config.githubAppClientId,
      client_secret: config.githubAppClientSecret,
      code,
    }),
  });

  const tokenData = await tokenResponse.json().catch(() => ({})) as {
    access_token?: string;
    scope?: string;
    error?: string;
    error_description?: string;
  };

  if (!tokenResponse.ok || !tokenData.access_token) {
    logGitHub(logContext, "error", "github.oauth.exchange.failed", {
      user_id: userId,
      installation_id: installationId,
      status_code: tokenResponse.status,
      reason: tokenData.error ?? "oauth_exchange_failed",
    });
    throw new Error("github_oauth_exchange_failed");
  }
  logGitHub(logContext, "info", "github.oauth.exchange.succeeded", {
    user_id: userId,
    installation_id: installationId,
  });

  const identity = await fetchGitHubUser(tokenData.access_token, tokenData.scope ?? null);
  await upsertGitHubIdentity({
    userId,
    githubUserId: identity.githubUserId,
    login: identity.login,
    avatarUrl: identity.avatarUrl,
    scope: identity.scope,
  });

  const installationIds = await fetchUserInstallationIds(tokenData.access_token);
  logGitHub(logContext, "info", "github.oauth.installations.loaded", {
    user_id: userId,
    installation_id: installationId,
    installation_count: installationIds.length,
  });
  return selectUserInstallation(installationIds, installationId);
}

export async function fetchInstallationDetails(
  installationId: number,
  logContext: GitHubLogContext = {},
): Promise<GitHubInstallationDetails> {
  const jwt = await createAppJwt();
  logGitHub(logContext, "debug", "github.installation.fetch.start", {
    installation_id: installationId,
  });
  const data = await githubJson<{
    id: number;
    account: { id: number; login: string } | null;
    target_type: string;
    repository_selection: string;
    permissions: Record<string, unknown>;
    suspended_at: string | null;
  }>(`${GITHUB_API}/app/installations/${installationId}`, {
    authorization: `Bearer ${jwt}`,
    logContext,
  });

  if (data.id !== installationId) {
    throw new Error("GitHub installation ID mismatch");
  }
  if (!data.account) {
    throw new Error("GitHub installation has no account");
  }
  logGitHub(logContext, "info", "github.installation.fetch.succeeded", {
    installation_id: installationId,
    target_type: data.target_type,
    repository_selection: data.repository_selection,
    status: data.suspended_at ? "suspended" : "active",
    has_contents_write: data.permissions.contents === "write",
  });

  return {
    id: data.id,
    account: {
      id: data.account.id,
      login: data.account.login,
    },
    targetType: data.target_type,
    repositorySelection: data.repository_selection,
    permissions: data.permissions,
    status: data.suspended_at ? "suspended" : "active",
    suspendedAt: data.suspended_at ? new Date(data.suspended_at) : null,
  };
}

export async function fetchInstallationRepositories(
  installationId: number,
  logContext: GitHubLogContext = {},
): Promise<GitHubRepositoryDetails[]> {
  const token = await mintInstallationAccessToken(installationId, undefined, logContext);
  logGitHub(logContext, "debug", "github.repositories.fetch.start", {
    installation_id: installationId,
  });
  const repositories: Array<{
      id: number;
      full_name: string;
      owner: { login: string };
      default_branch?: string | null;
      private: boolean;
    }> = [];
  for (let page = 1; page <= 100; page += 1) {
    const data = await githubJson<{
      repositories: typeof repositories;
    }>(`${GITHUB_API}/installation/repositories?per_page=100&page=${page}`, {
      authorization: `Bearer ${token}`,
      logContext,
    });
    repositories.push(...data.repositories);
    if (data.repositories.length < 100) break;
    if (page === 100) throw new Error("GitHub repository list exceeded verification limit");
  }

  logGitHub(logContext, "info", "github.repositories.fetch.succeeded", {
    installation_id: installationId,
    repository_count: repositories.length,
  });
  return repositories.map((repo) => ({
    repoId: repo.id,
    fullName: repo.full_name,
    owner: repo.owner.login,
    defaultBranch: repo.default_branch ?? null,
    private: repo.private,
  }));
}

/** Checks live App installation state and the exact selected numeric repository ID. */
export async function checkInstallationHealth(input: {
  installationId: number;
  repositoryId: number;
  logContext?: GitHubLogContext;
}): Promise<GitHubHealthResult> {
  try {
    const installation = await fetchInstallationDetails(input.installationId, input.logContext);
    if (installation.status === "suspended") return { status: "suspended", reasonCode: "installation_suspended" };
    if (!hasContentsWritePermission(installation.permissions)) {
      return { status: "unavailable", reasonCode: "required_permission_missing" };
    }
    const repositories = await fetchInstallationRepositories(input.installationId, input.logContext);
    return repositories.some((repository) => repository.repoId === input.repositoryId)
      ? { status: "healthy", reasonCode: null }
      : { status: "repository_access_removed", reasonCode: "selected_repository_not_accessible" };
  } catch (error) {
    const statusCode = error instanceof GitHubApiError ? error.statusCode : null;
    return classifyGitHubHealthFailure(statusCode);
  }
}

export function hasContentsWritePermission(permissions: Record<string, unknown>): boolean {
  return permissions.contents === "write";
}

export async function acquireGitHubRepository(
  repositoryId: string,
  logContext: GitHubLogContext & { userId: string; workspaceId: string },
): Promise<{ url: string; token: string } | null> {
  const { userId, workspaceId } = logContext;
  const { ensureFreshWorkspaceGitHubHealth } = await import("./github-health.js");
  if (!await ensureFreshWorkspaceGitHubHealth({
    expectedRepositoryId: repositoryId,
    workspaceId,
    userId,
    logger: logContext.logger,
    requestId: logContext.requestId,
  })) return null;

  const linked = await getEnabledRepositoryForWorkspace(workspaceId);
  if (!linked || linked.installation.status !== "active") {
    logGitHub(logContext, "warn", "github.repo.unavailable", {
      user_id: userId,
      workspace_id: workspaceId,
      reason: linked ? "installation_not_active" : "enabled_repository_missing",
      installation_status: linked?.installation.status ?? null,
    });
    return null;
  }

  // The selected repository may have changed since the ledger layout was loaded.
  if (linked.repository.id !== repositoryId) return null;

  const token = await mintRepoTokenOrLogUnavailable({
    installationId: linked.installation.installation_id,
    repositoryId: linked.repository.repo_id,
    logContext: { ...logContext, workspaceId, userId },
    unavailableEvent: "github.repo.unavailable",
  });
  if (!token) {
    return null;
  }
  logGitHub(logContext, "info", "github.repo.ready", {
    user_id: userId,
    workspace_id: workspaceId,
    installation_id: linked.installation.installation_id,
    repository_id: linked.repository.repo_id,
  });
  return {
    url: `https://github.com/${linked.repository.full_name}.git`,
    token,
  };
}

export async function getWorkspaceSetupRepoWithLog(
  workspaceId: string,
  userId: string,
  logContext: GitHubLogContext = {},
): Promise<{
  url: string;
  token: string;
  repositoryId: string;
  repoId: number;
  fullName: string;
} | null> {
  const linked = await getEnabledRepositoryForWorkspace(workspaceId);
  if (!linked || linked.installation.status !== "active") {
    logGitHub(logContext, "warn", "github.setup_repo.unavailable", {
      user_id: userId,
      workspace_id: workspaceId,
      reason: linked ? "installation_not_active" : "enabled_repository_missing",
      installation_status: linked?.installation.status ?? null,
    });
    return null;
  }

  const token = await mintRepoTokenOrLogUnavailable({
    installationId: linked.installation.installation_id,
    repositoryId: linked.repository.repo_id,
    logContext: { ...logContext, workspaceId, userId },
    unavailableEvent: "github.setup_repo.unavailable",
  });
  if (!token) {
    return null;
  }
  logGitHub(logContext, "info", "github.setup_repo.ready", {
    user_id: userId,
    workspace_id: workspaceId,
    installation_id: linked.installation.installation_id,
    repository_id: linked.repository.repo_id,
  });
  return {
    url: `https://github.com/${linked.repository.full_name}.git`,
    token,
    repositoryId: linked.repository.id,
    repoId: linked.repository.repo_id,
    fullName: linked.repository.full_name,
  };
}

/** Mint a one-hour installation token for an immutable MCP connection binding. */
export async function getMcpRepoToken(input: {
  workspaceId: string;
  installationId: number;
  repositoryId: number;
  accessMode: "read" | "write";
  logContext?: GitHubLogContext;
}): Promise<string> {
  return mintInstallationAccessToken(input.installationId, input.repositoryId, { ...input.logContext, workspaceId: input.workspaceId }, input.accessMode);
}

export async function validateMcpBranch(input: {
  fullName: string;
  branch: string;
  token: string;
}): Promise<boolean> {
  if (!/^[^\x00-\x20~^:?*\[\]\\]{1,255}$/.test(input.branch)) return false;
  const response = await fetch(`${GITHUB_API}/repos/${input.fullName}/branches/${encodeURIComponent(input.branch)}`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${input.token}`,
      "User-Agent": "beanpilot-srv",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  return response.ok;
}

async function fetchGitHubUser(token: string, scope: string | null): Promise<GitHubOAuthIdentity> {
  const data = await githubJson<{
    id: number;
    login: string;
    avatar_url?: string | null;
  }>(`${GITHUB_API}/user`, {
    authorization: `Bearer ${token}`,
  });

  return {
    githubUserId: data.id,
    login: data.login,
    avatarUrl: data.avatar_url ?? null,
    scope,
  };
}

export async function fetchUserInstallationIds(token: string): Promise<number[]> {
  if (!config.githubAppId) throw new Error("GitHub OAuth client configuration is incomplete");
  const ids = new Set<number>();
  for (let page = 1; page <= 100; page += 1) {
    const data = await githubJson<{
      installations: Array<{ id: number | string; app_id: number | string }>;
    }>(`${GITHUB_API}/user/installations?per_page=100&page=${page}`, {
      authorization: `Bearer ${token}`,
    });
    for (const installation of data.installations) {
      if (String(installation.app_id) === config.githubAppId) {
        ids.add(toSafeInteger(installation.id, "installation_id"));
      }
    }
    if (data.installations.length < 100) return [...ids];
  }
  throw new Error("github_installation_list_limit_exceeded");
}

async function mintInstallationAccessToken(
  installationId: number,
  repositoryId?: number,
  logContext: GitHubLogContext = {},
  accessMode: "read" | "write" = "write",
): Promise<string> {
  if (repositoryId && logContext.workspaceId) {
    const workspaceId = logContext.workspaceId;
    const revision = await getRepositoryAuthorizationRevision(workspaceId, installationId, repositoryId);
    if (!revision) throw new Error("repository_authorization_unavailable");
    return executionTokens.get(
      `${workspaceId}:${installationId}:${repositoryId}:${accessMode}:${revision}`,
      () => mintTokenResponse(installationId, repositoryId, logContext, accessMode),
      async () => await getRepositoryAuthorizationRevision(workspaceId, installationId, repositoryId) === revision,
      (decision) => logGitHub(logContext, "info", "github.execution_token.cache", { decision, installation_id: installationId, repository_id: repositoryId }),
    );
  }
  return (await mintTokenResponse(installationId, repositoryId, logContext, accessMode)).token;
}

async function mintTokenResponse(
  installationId: number, repositoryId: number | undefined, logContext: GitHubLogContext,
  accessMode: "read" | "write",
): Promise<{ token: string; expiresAt: number }> {
  const started = performance.now();
  const jwt = await createAppJwt();
  const body: {
    permissions: { contents: "read" | "write" };
    repository_ids?: number[];
  } = {
    permissions: { contents: accessMode },
  };

  if (repositoryId) {
    body.repository_ids = [repositoryId];
  }

  logGitHub(logContext, "debug", "github.installation_token.mint.start", {
    installation_id: installationId,
    repository_id: repositoryId ?? null,
  });
  const data = await githubJson<{
    token?: string;
    expires_at?: string;
    repositories?: Array<{ id: number | string; full_name?: string }>;
    permissions?: Record<string, unknown>;
  }>(`${GITHUB_API}/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    authorization: `Bearer ${jwt}`,
    body,
    logContext,
  });

  if (!data.token) {
    logGitHub(logContext, "error", "github.installation_token.mint.failed", {
      installation_id: installationId,
      repository_id: repositoryId ?? null,
      reason: "missing_token",
    });
    throw new Error("GitHub installation token response did not include a token");
  }

  if (data.expires_at) {
    const expiresAt = new Date(data.expires_at).getTime();
    if (!Number.isFinite(expiresAt) || expiresAt - Date.now() > 60 * 60 * 1000 + 60 * 1000) {
      logGitHub(logContext, "error", "github.installation_token.mint.failed", {
        installation_id: installationId,
        repository_id: repositoryId ?? null,
        reason: "unexpected_expiry",
      });
      throw new Error("GitHub installation token expiry was outside the expected one-hour window");
    }
  }

  const grantedContents = data.permissions?.contents;
  if (accessMode === "write" ? grantedContents !== "write" : grantedContents !== "read" && grantedContents !== "write") {
    logGitHub(logContext, "error", "github.installation_token.mint.failed", {
      installation_id: installationId,
      repository_id: repositoryId ?? null,
      reason: accessMode === "write" ? "missing_contents_write_permission" : "missing_contents_read_permission",
    });
    throw new Error("GitHub installation token did not grant contents write permission");
  }

  if (repositoryId) {
    const grantedRepositories = data.repositories ?? [];
    if (grantedRepositories.length !== 1) {
      logGitHub(logContext, "error", "github.installation_token.mint.failed", {
        installation_id: installationId,
        repository_id: repositoryId,
        reason: "repository_scope_count_mismatch",
        repository_count: grantedRepositories.length,
      });
      throw new Error("GitHub installation token was not scoped to exactly one repository");
    }

    const grantedRepositoryId = toSafeInteger(grantedRepositories[0].id, "repository_id");
    if (grantedRepositoryId !== repositoryId) {
      logGitHub(logContext, "error", "github.installation_token.mint.failed", {
        installation_id: installationId,
        repository_id: repositoryId,
        granted_repository_id: grantedRepositoryId,
        reason: "repository_scope_mismatch",
      });
      throw new Error("GitHub installation token repository scope did not match the selected repository");
    }
  }

  logGitHub(logContext, "info", "github.installation_token.mint.succeeded", {
    installation_id: installationId,
    repository_id: repositoryId ?? null,
    expires_at_present: Boolean(data.expires_at),
    duration_ms: Math.round(performance.now() - started),
  });
  return { token: data.token, expiresAt: data.expires_at ? Date.parse(data.expires_at) : NaN };
}

async function mintRepoTokenOrLogUnavailable(input: {
  installationId: number;
  repositoryId: number;
  logContext: GitHubLogContext;
  unavailableEvent: "github.repo.unavailable" | "github.setup_repo.unavailable";
}): Promise<string | null> {
  try {
    return await mintInstallationAccessToken(
      input.installationId,
      input.repositoryId,
      input.logContext,
    );
  } catch (error) {
    const githubError = error instanceof GitHubApiError ? error : null;
    logGitHub(input.logContext, "warn", input.unavailableEvent, {
      installation_id: input.installationId,
      repository_id: input.repositoryId,
      reason: "installation_token_mint_failed",
      status_code: githubError?.statusCode ?? null,
      github_reason: githubError?.reason ?? toReasonCode(error instanceof Error ? error.message : "unknown_error"),
      error_type: error instanceof Error ? error.name : "UnknownError",
    });
    return null;
  }
}

async function createAppJwt(): Promise<string> {
  if (!config.githubAppId) {
    throw new Error("GITHUB_APP_ID is not configured");
  }
  if (!config.githubAppPrivateKeyPath) {
    throw new Error("GITHUB_APP_PRIVATE_KEY_PATH is not configured");
  }

  const privateKey = await readFile(config.githubAppPrivateKeyPath, "utf8");
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlJson({ alg: "RS256", typ: "JWT" });
  const payload = base64UrlJson({
    iat: now - 60,
    exp: now + 9 * 60,
    iss: config.githubAppId,
  });
  const input = `${header}.${payload}`;
  const signature = createSign("RSA-SHA256").update(input).sign(privateKey, "base64url");
  return `${input}.${signature}`;
}

async function githubJson<T>(
  url: string,
  options: {
    method?: "GET" | "POST";
    authorization: string;
    body?: unknown;
    logContext?: GitHubLogContext;
  },
): Promise<T> {
  const started = performance.now();
  const response = await fetch(url, {
    method: options.method ?? "GET",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: options.authorization,
      "Content-Type": "application/json",
      "User-Agent": "beanpilot-srv",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });

  const data = await response.json().catch(() => ({}));
  const stage = url.endsWith("/access_tokens") ? "token_mint" : url.includes("/installation/repositories?") ? "repository_listing" : /\/app\/installations\/\d+$/.test(url) ? "installation_check" : "other";
  logGitHub(options.logContext ?? {}, "info", "github.http.completed", { stage, duration_ms: Math.round(performance.now() - started), status_code: response.status });
  if (!response.ok) {
    const message = typeof data?.message === "string" ? data.message : `GitHub API returned ${response.status}`;
    throw new GitHubApiError(message, response.status);
  }

  return data as T;
}

function logGitHub(
  context: GitHubLogContext,
  level: "debug" | "info" | "warn" | "error",
  event: string,
  fields: Record<string, unknown>,
): void {
  if (!context.logger) return;
  logOperationalEvent(context.logger, level, event, {
    request_id: context.requestId,
    user_id: context.userId,
    workspace_id: context.workspaceId,
    ...fields,
  });
}

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function toSafeInteger(value: number | string, fieldName: string): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid GitHub ${fieldName}`);
  }
  return parsed;
}
