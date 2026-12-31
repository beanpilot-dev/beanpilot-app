export const GITHUB_INTEGRATION_STATUSES = [
  "not_connected",
  "installing",
  "installed_unverified",
  "installed_verified",
  "repos_selected",
  "setting_up",
  "ready",
  "failed",
  "revoked",
  "suspended",
] as const;

export type GitHubIntegrationStatus = (typeof GITHUB_INTEGRATION_STATUSES)[number];

const allowedTransitions: Record<GitHubIntegrationStatus, readonly GitHubIntegrationStatus[]> = {
  not_connected: ["installing", "revoked", "suspended"],
  installing: ["setting_up", "failed", "revoked", "suspended", "not_connected"],
  // An older server may have stopped between the now-atomic callback steps.
  installed_unverified: ["installing", "failed", "revoked", "suspended", "not_connected"],
  installed_verified: ["installing", "failed", "revoked", "suspended", "not_connected"],
  repos_selected: ["installing", "failed", "revoked", "suspended", "not_connected"],
  setting_up: ["ready", "failed", "revoked", "suspended", "not_connected"],
  ready: ["failed", "revoked", "suspended", "not_connected"],
  failed: ["installing", "revoked", "suspended", "not_connected"],
  revoked: ["installing", "ready", "suspended", "not_connected"],
  suspended: ["installing", "ready", "revoked", "not_connected"],
};

export function isGitHubIntegrationStatus(value: string): value is GitHubIntegrationStatus {
  return (GITHUB_INTEGRATION_STATUSES as readonly string[]).includes(value);
}

export function assertValidTransition(
  from: GitHubIntegrationStatus,
  to: GitHubIntegrationStatus,
): void {
  if (!canTransition(from, to)) {
    throw new Error(`Invalid GitHub integration status transition: ${from} -> ${to}`);
  }
}

export function canTransition(from: GitHubIntegrationStatus, to: GitHubIntegrationStatus): boolean {
  return from === to || allowedTransitions[from].includes(to);
}

export function canStartOnboarding(status: GitHubIntegrationStatus): boolean {
  return canTransition(status, "installing");
}
