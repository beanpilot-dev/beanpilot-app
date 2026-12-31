import dotenv from "dotenv";
import type { FastifyBaseLogger } from "fastify";
import { logOperationalEvent } from "./lib/logging.js";
import { resolvePublicUrls } from "./lib/public-urls.js";

const demo = process.env.BEANPILOT_DEMO === "1";
if (!demo && process.env.BEANPILOT_STANDALONE !== "1") dotenv.config();
if (!["0", "1", undefined].includes(process.env.BEANPILOT_STANDALONE)) {
  throw new Error("BEANPILOT_STANDALONE must be 0 or 1");
}
const standalone = process.env.BEANPILOT_STANDALONE === "1";
if (standalone && !["0", "1", undefined].includes(process.env.BEANPILOT_RETAIN_TOOL_DETAILS)) {
  throw new Error("BEANPILOT_RETAIN_TOOL_DETAILS must be 0 or 1");
}
if (standalone && process.env.BEANPILOT_DEMO === "1") throw new Error("Standalone and guest deployments must be separate");
// Standalone serves MCP and owner review on its own origin. Keep the same
// HTTPS requirement as hosted MCP, including the explicit LAN development opt-in.
const mcpEnabled = boolEnv("MCP_ENABLED", standalone);
const publicUrls = resolvePublicUrls(standalone
  ? { ...process.env, MCP_ENABLED: String(mcpEnabled), SITE_URL: "", MCP_PUBLIC_BASE_URL: "" }
  : process.env);

export type RateLimitPolicyName =
  | "anonymousClient"
  | "authenticatedUser"
  | "chat"
  | "chatContinuation"
  | "onboardingMutation"
  | "cacheWarmup"
  | "upload"
  | "auth"
  | "inviteRequest"
  | "activation"
  | "pendingAction"
  | "githubRecheck";

export interface RateLimitPolicyConfig {
  max: number;
  windowSeconds: number;
  failClosed: boolean;
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (!raw) return fallback;
  return raw === "true";
}

function rateLimitPolicy(
  prefix: string,
  fallbackMax: number,
  fallbackWindowSeconds: number,
  fallbackFailClosed: boolean,
): RateLimitPolicyConfig {
  return {
    max: intEnv(`RATE_LIMIT_${prefix}_MAX`, fallbackMax),
    windowSeconds: intEnv(`RATE_LIMIT_${prefix}_WINDOW_SECONDS`, fallbackWindowSeconds),
    failClosed: boolEnv(`RATE_LIMIT_${prefix}_FAIL_CLOSED`, fallbackFailClosed),
  };
}

export const config = {
  demo,
  standalone,
  retainToolDetails: standalone && process.env.BEANPILOT_RETAIN_TOOL_DETAILS !== "0",
  port: parseInt(process.env.PORT || "9000", 10),
  host: process.env.HOST || "0.0.0.0",

  databaseUrl: process.env.DATABASE_URL || "postgresql://localhost:5432/finance_agent",

  agentCoreUrl: process.env.AGENT_CORE_URL || "http://localhost:8000",

  trustProxy: process.env.TRUST_PROXY !== "false",

  // LLM
  llmApiKey: (demo
    ? process.env.DEMO_MODEL_KEY : process.env.OPENAI_API_KEY)?.trim() || "",
  modelHistory: { present: false } as { present: boolean },
  personalModels: !demo && process.env.BEANPILOT_PERSONAL_MODELS === "1",
  modelCompatDomains: !demo && process.env.BEANPILOT_PERSONAL_MODELS === "1"
    ? process.env.BEANPILOT_MODEL_COMPAT_DOMAINS : undefined,
  llmModel: process.env.LLM_MODEL || "deepseek-chat",

  uploadDir: "/tmp/uploads",

  // Better Auth (defaults for local dev)
  betterAuthSecret: process.env.BETTER_AUTH_SECRET || "",
  ...publicUrls,
  allowOpenRegistration: !standalone && process.env.ALLOW_OPEN_REGISTRATION === "true",
  showContextInspector: !standalone && process.env.SHOW_CONTEXT_INSPECTOR === "true",
  enableChatAttachments: !standalone && process.env.ENABLE_CHAT_ATTACHMENTS === "true",
  enableLocalAdminPanel: !standalone && (process.env.ENABLE_LOCAL_ADMIN_PANEL === "true"
    || (process.env.NODE_ENV === "development" && process.env.ENABLE_LOCAL_ADMIN_PANEL !== "false")),

  mcpEnabled,
  mcpOAuthEnabled: !standalone && publicUrls.mcpOAuthEnabled,
  mcpSetupDocsUrl: process.env.MCP_SETUP_DOCS_URL || "",
  ledgerRuntimeSecret: process.env.LEDGER_RUNTIME_SECRET || "",
  mcpProposalKey: process.env.MCP_PROPOSAL_KEY || "",

  rateLimits: {
    backend: "memory",
    anonymousClient: rateLimitPolicy("ANONYMOUS_CLIENT", 240, 60, false),
    authenticatedUser: rateLimitPolicy("AUTHENTICATED_USER", 480, 60, false),
    chat: rateLimitPolicy("CHAT", 20, 60, true),
    chatContinuation: rateLimitPolicy("CHAT_CONTINUATION", 40, 60, true),
    onboardingMutation: rateLimitPolicy("ONBOARDING_MUTATION", 40, 300, true),
    cacheWarmup: rateLimitPolicy("CACHE_WARMUP", 10, 60, false),
    upload: rateLimitPolicy("UPLOAD", 40, 3600, true),
    auth: rateLimitPolicy("AUTH", 40, 60, false),
    inviteRequest: rateLimitPolicy("INVITE_REQUEST", 10, 3600, true),
    activation: rateLimitPolicy("ACTIVATION", 40, 3600, true),
    pendingAction: rateLimitPolicy("PENDING_ACTION", 40, 60, true),
    githubRecheck: rateLimitPolicy("GITHUB_RECHECK", 8, 300, false),
  } satisfies Record<RateLimitPolicyName, RateLimitPolicyConfig> & { backend: "memory" },

  // SMTP email
  smtpHost: process.env.SMTP_HOST || "",
  smtpPort: parseInt(process.env.SMTP_PORT || "587", 10),
  smtpUser: process.env.SMTP_USER || "",
  smtpPass: process.env.SMTP_PASS || "",
  emailFrom: process.env.EMAIL_FROM || "",
  emailReplyTo: process.env.EMAIL_REPLY_TO || "",

  // GitHub App
  githubAppId: process.env.GITHUB_APP_ID || "",
  githubAppClientId: process.env.GITHUB_APP_CLIENT_ID || "",
  githubAppClientSecret: process.env.GITHUB_APP_CLIENT_SECRET || "",
  githubAppPrivateKeyPath: process.env.GITHUB_APP_PRIVATE_KEY_PATH || "",
  githubAppInstallUrl: process.env.GITHUB_APP_INSTALL_URL || "",
  githubAppWebhookSecret: process.env.GITHUB_APP_WEBHOOK_SECRET || "",
} as const;

export function requireStandaloneConfig(): void {
  if (!config.standalone || config.demo) throw new Error("Standalone mode required");
  if (config.betterAuthSecret.trim().length < 32 || !config.ledgerRuntimeSecret.trim()
    || config.betterAuthSecret === config.ledgerRuntimeSecret) {
    throw new Error("Set separate BETTER_AUTH_SECRET and LEDGER_RUNTIME_SECRET values");
  }
}

/**
 * Validates required configuration at server startup.
 * - Hard-fails (throws) if BETTER_AUTH_SECRET is absent in non-development/non-test environments.
 * - Warns if OPENAI_API_KEY is absent.
 *
 * Must be called before the server starts accepting connections.
 */
export function validateConfig(logger: FastifyBaseLogger): void {
  if (config.standalone) return requireStandaloneConfig();
  const nodeEnv = process.env.NODE_ENV;
  const isLocalEnv = nodeEnv === "development" || nodeEnv === "test";

  if (!config.betterAuthSecret && !isLocalEnv) {
    logOperationalEvent(logger, "error", "srv.config.invalid", {
      reason: "BETTER_AUTH_SECRET is not set",
    });
    throw new Error("BETTER_AUTH_SECRET is not set");
  }

  if (config.mcpEnabled) {
    if (!config.ledgerRuntimeSecret) {
      logOperationalEvent(logger, "warn", "srv.config.warning", {
        reason: "LEDGER_RUNTIME_SECRET is not set while MCP is enabled",
      });
    }
  }

  if (!config.demo && !config.llmApiKey) {
    logOperationalEvent(logger, "warn", "srv.config.warning", {
      reason: "OPENAI_API_KEY is not set",
    });
  }
}
