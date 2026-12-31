/**
 * Focused verification for:
 * 1. Empty-repo onboarding `head_sha` / `expected_head_sha` preservation (`""` vs `null`).
 * 2. Onboarding welcome-run deduplication (`activeRun`, `reused`, `activeConflict`).
 * 3. RFC 8414 & OIDC discovery routes through real Better Auth MCP provider + HTTPS protocol forwarding.
 * 4. Invite-request SMTP 503 failure handling, active-token resend cooldown, concurrency, and log redaction.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import Fastify from "fastify";
import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { memoryAdapter } from "@better-auth/memory-adapter";
import type { InviteRequestRouteOptions } from "../src/routes/invite-requests.js";

process.env.RATE_LIMIT_AUTH_MAX = "300";
process.env.RATE_LIMIT_INVITE_REQUEST_MAX = "300";
const origin = "https://auth.example.test";
process.env.BETTER_AUTH_URL = origin;
process.env.FRONTEND_URL = "https://app.example.test";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("base64url");

const { headShaOrNull, safeAgentResult, setupRequest } = await import("../src/routes/onboarding.js");
const { startOnboardingWelcomeRun } = await import("../src/services/onboarding-welcome.js");
const { default: authRoutes } = await import("../src/routes/auth.js");
const { default: inviteRequestRoutes } = await import("../src/routes/invite-requests.js");

// --- 1. Empty-repo expected_head_sha preservation ---
assert.equal(headShaOrNull(""), "");
assert.equal(headShaOrNull("a".repeat(40)), "a".repeat(40));
assert.equal(headShaOrNull(null), null);
assert.equal(headShaOrNull(undefined), null);
assert.equal(headShaOrNull(123), null);

const emptyRepoDiscovery = safeAgentResult({
  discovery_status: "clean_repo",
  head_sha: "",
  candidates: [],
});
assert.equal(emptyRepoDiscovery.head_sha, "");

const missingShaDiscovery = safeAgentResult({
  discovery_status: "clean_repo",
  head_sha: null,
});
assert.equal(missingShaDiscovery.head_sha, null);

const setupFromAttempt = setupRequest(
  { operation: "initialize_ledger" },
  { url: "https://github.com/example/empty.git", token: "tok" },
  "user_1",
  "req_1",
  { expected_head_sha: "" },
);
assert.equal(setupFromAttempt.expected_head_sha, "");
assert.equal(setupFromAttempt.entry_path, "data/main.beancount");
assert.equal(setupFromAttempt.sidecar_main_path, undefined);
assert.equal(setupFromAttempt.sidecar_write_dir, undefined);
assert.equal(setupFromAttempt.operating_currency, null);

const setupFromBody = setupRequest(
  { operation: "initialize_ledger", expected_head_sha: "" },
  { url: "https://github.com/example/empty.git", token: "tok" },
  "user_1",
  "req_2",
  { expected_head_sha: null },
);
assert.equal(setupFromBody.expected_head_sha, "");

const setupMissingSha = setupRequest(
  { operation: "initialize_ledger" },
  { url: "https://github.com/example/empty.git", token: "tok" },
  "user_1",
  "req_3",
  { expected_head_sha: null },
);
assert.equal(setupMissingSha.expected_head_sha, null);

// --- 2. Onboarding welcome-run deduplication ---
const noopLogger = Fastify({ logger: false }).log;
const fixtureWorkspace = {
  id: "ws_1",
  storage_kind: "github" as const,
  name: "Personal",
  integration_status: "ready" as const,
  integration_status_reason: null,
  created_at: new Date(),
  updated_at: new Date(),
};
const fixtureConversation = {
  id: "conv_1",
  user_id: "user_1",
  workspace_id: "ws_1",
  name: "Welcome to BeanPilot",
  tag: "welcome",
  account_whitelist: [],
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};
const fixtureRun = {
  id: "run_1",
  conversation_id: "conv_1",
  workflow_id: "wf_1",
  triggering_message_id: "msg_1",
  triggering_action_id: null,
  final_assistant_message_id: null,
  status: "running" as const,
  phase: "started",
  client_request_id: "onboarding-welcome-ws_1",
  request_id: "req_1",
  agent_version: "srv-onboarding-welcome",
  prompt_version: "srv-onboarding-welcome-v1",
  context_manifest: {},
  failure_code: null,
  failure_message: null,
  failure_metadata: {},
  started_at: new Date().toISOString(),
  ended_at: null,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};
const welcomeInput = {
  logger: noopLogger,
  userId: "user_1",
  workspace: fixtureWorkspace,
  requestId: "req_welcome",
  setupKind: "initialized_ledger" as const,
  conversation: fixtureConversation,
  locale: "en",
};
const fixtureWorkflow = {
  id: fixtureRun.workflow_id, conversation_id: fixtureConversation.id, workspace_id: fixtureWorkspace.id,
  repository_id: null, protocol_mode: "pending_action" as const, status: "active" as const,
  created_by_run_id: null, superseded_by_workflow_id: null, metadata: {},
  created_at: fixtureRun.created_at, updated_at: fixtureRun.updated_at, completed_at: null,
};

// Case 2a: activeRun already exists -> returns null (no duplicate background dispatch)
let workflowCreated = 0;
const whenActive = await startOnboardingWelcomeRun(welcomeInput, {
  getActiveRun: async () => fixtureRun,
  createWorkflow: async () => { workflowCreated += 1; return fixtureWorkflow; },
  startAgentRunWithMessage: async () => { throw new Error("should not be called"); },
});
assert.equal(whenActive, null);
assert.equal(workflowCreated, 0);

// Case 2b: runStart.reused === true -> returns null
const whenReused = await startOnboardingWelcomeRun(welcomeInput, {
  getActiveRun: async () => null,
  createWorkflow: async () => fixtureWorkflow,
  startAgentRunWithMessage: async () => ({ run: fixtureRun, message: null, reused: true, activeConflict: null }),
});
assert.equal(whenReused, null);

// Case 2c: an existing run conflicts with the start -> returns null
const whenConflict = await startOnboardingWelcomeRun(welcomeInput, {
  getActiveRun: async () => null,
  createWorkflow: async () => fixtureWorkflow,
  startAgentRunWithMessage: async () => ({ run: fixtureRun, message: null, reused: false, activeConflict: fixtureRun }),
});
assert.equal(whenConflict, null);

// Case 2d: fresh run -> returns { run, messageContent }
const whenFresh = await startOnboardingWelcomeRun(welcomeInput, {
  getActiveRun: async () => null,
  createWorkflow: async () => fixtureWorkflow,
  startAgentRunWithMessage: async ({ message }) => ({
    run: fixtureRun, reused: false, activeConflict: null,
    message: { ...message, id: fixtureRun.triggering_message_id, conversation_id: fixtureConversation.id,
      sequence: 1, created_at: fixtureRun.created_at, updated_at: fixtureRun.updated_at },
  }),
});
assert.ok(whenFresh);
assert.equal(whenFresh.run.id, "run_1");
assert.ok(whenFresh.messageContent.length > 0);

// --- 3. RFC 8414 & OIDC discovery routes + HTTPS protocol forwarding ---
const memoryDb: Record<string, unknown[]> = Object.fromEntries([
  "user", "session", "account", "verification", "oauthClient", "oauthResource",
  "oauthClientResource", "oauthRefreshToken", "oauthAccessToken", "oauthConsent",
  "oauthClientAssertion", "jwks",
].map((model) => [model, []]));

const testAuth = betterAuth({
  database: memoryAdapter(memoryDb),
  baseURL: origin,
  basePath: "/api/auth",
  secret: randomBytes(32).toString("base64url"),
  emailAndPassword: { enabled: true },
  plugins: [
    jwt(),
    mcp({
      loginPage: `${origin}/login`,
      consentPage: `${origin}/mcp/consent`,
      resource: `${origin}/api/mcp`,
      scopes: ["openid", "profile", "email", "offline_access", "ledger:read", "ledger:propose"],
      allowDynamicClientRegistration: false,
      clientRegistrationRequirePKCE: true,
    }),
  ],
});

const observedRequestUrls: string[] = [];
let mcpOAuthEnabledFlag = true;
const oauthApp = Fastify({ logger: false, trustProxy: true });
await oauthApp.register(authRoutes, {
  authHandler: async (req: Request) => {
    observedRequestUrls.push(req.url);
    return testAuth.handler(req);
  },
  isMcpOAuthEnabled: () => mcpOAuthEnabledFlag,
});

try {
  const httpsProxyHeaders = {
    host: "proxy.internal:9000",
    "x-forwarded-host": "untrusted.example.test",
    "x-forwarded-proto": "https",
  };
  const validDiscoveryPaths = [
    "/.well-known/oauth-authorization-server/api/auth",
    "/.well-known/openid-configuration/api/auth",
    "/api/auth/.well-known/oauth-authorization-server",
    "/api/auth/.well-known/openid-configuration",
    "/.well-known/oauth-authorization-server",
    "/.well-known/openid-configuration",
    "/.well-known/oauth-authorization-server/api/auth/",
    "/.well-known/openid-configuration/api/auth/",
  ];
  for (const path of validDiscoveryPaths) {
    const res = await oauthApp.inject({ method: "GET", url: path, headers: httpsProxyHeaders });
    assert.equal(res.statusCode, 200, `Expected 200 for ${path}, got ${res.statusCode}: ${res.body}`);
    const body = res.json();
    assert.equal(body.issuer, `${origin}/api/auth`, `Unexpected issuer for ${path}`);
    assert.equal(body.authorization_endpoint, `${origin}/api/auth/oauth2/authorize`, `Unexpected authorization_endpoint for ${path}`);
    assert.equal(body.token_endpoint, `${origin}/api/auth/oauth2/token`, `Unexpected token_endpoint for ${path}`);
  }

  // The issuer must stay on the configured public HTTPS origin behind a proxy.
  assert.ok(observedRequestUrls.length === validDiscoveryPaths.length);
  for (const observed of observedRequestUrls) {
    assert.equal(new URL(observed).origin, origin);
  }

  // Unknown suffixes must return 404
  for (const badPath of [
    "/.well-known/oauth-authorization-server/other",
    "/.well-known/oauth-authorization-server/api/auth/extra",
    "/.well-known/openid-configuration/other",
    "/.well-known/openid-configuration/api/auth/extra",
  ]) {
    const res = await oauthApp.inject({ method: "GET", url: badPath, headers: httpsProxyHeaders });
    assert.equal(res.statusCode, 404, `Expected 404 for ${badPath}, got ${res.statusCode}`);
  }

  // Disabled MCP OAuth must return 404 on root well-known paths
  mcpOAuthEnabledFlag = false;
  for (const path of [
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-authorization-server/api/auth",
    "/.well-known/openid-configuration",
    "/.well-known/openid-configuration/api/auth",
  ]) {
    const res = await oauthApp.inject({ method: "GET", url: path, headers: httpsProxyHeaders });
    assert.equal(res.statusCode, 404, `Expected 404 when MCP OAuth disabled for ${path}`);
  }
} finally {
  await oauthApp.close();
}

// --- 4. Invite-request SMTP 503 + resend cooldown + log redaction ---
const logLines: string[] = [];
const logStream = new Writable({
  write(chunk, _encoding, callback) {
    logLines.push(chunk.toString("utf8"));
    callback();
  },
});

let clockMs = 1_700_000_000_000;
let shouldFailSmtp = false;
const sent: Array<{ email: string; token: string }> = [];
const existingUsers = new Set<string>(["existing-user@secret-domain.test"]);
const invites = new Set<string>();
const tokens = new Map<string, { id: string; token: string; expired: boolean; used: boolean }>();

const inviteApp = Fastify({ logger: { stream: logStream } });
await inviteApp.register(inviteRequestRoutes, {
  now: () => clockMs,
  resendCooldownMs: 60_000,
  userEmailExists: async (email) => existingUsers.has(email),
  inviteRequestEmailExists: async (email) => invites.has(email),
  createInviteRequest: async ({ email }) => {
    invites.add(email);
    return `inv_${email.length}`;
  },
  createActivationToken: async (email) => {
    const record = { id: "tok_1", token: `tok_${email}_1`, expired: false, used: false };
    tokens.set(email, record);
    return { id: record.id, token: record.token };
  },
  renewExpiredActivationToken: async (email) => {
    const existing = tokens.get(email);
    if (!existing || existing.used || !existing.expired) return null;
    const renewed = { id: "tok_2", token: `tok_${email}_renewed`, expired: false, used: false };
    tokens.set(email, renewed);
    return { id: renewed.id, token: renewed.token };
  },
  findActiveActivationToken: async (email) => {
    const existing = tokens.get(email);
    if (!existing || existing.used || existing.expired) return null;
    return { id: existing.id, token: existing.token };
  },
  sendActivationEmail: async (email, token) => {
    if (shouldFailSmtp) throw new Error("smtp_timeout");
    sent.push({ email, token });
  },
} satisfies InviteRequestRouteOptions);

try {
  const sendInvite = (email: string) =>
    inviteApp.inject({
      method: "POST",
      url: "/invite-requests",
      payload: { email, getting_started: "new_to_beancount", agreed_terms: true },
    });

  // 4a. Initial SMTP failure -> 503 activation_email_failed, NO cooldown recorded
  shouldFailSmtp = true;
  const failed = await sendInvite("alice-private@secret-domain.test");
  assert.equal(failed.statusCode, 503);
  assert.equal(failed.json().code, "activation_email_failed");
  assert.equal(failed.json().detail, "Could not send activation email right now. Please try again shortly.");
  assert.ok(failed.json().request_id);
  assert.equal(sent.length, 0);

  // 4b. Immediate retry once SMTP recovers -> 201, resends existing active token
  shouldFailSmtp = false;
  const retried = await sendInvite("alice-private@secret-domain.test");
  assert.equal(retried.statusCode, 201);
  assert.equal(retried.json().message, "Activation email sent.");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].token, "tok_alice-private@secret-domain.test_1");

  // 4c. Immediate second click -> 429 resend_cooldown with Retry-After, no email sent
  const throttled = await sendInvite("ALICE-PRIVATE@secret-domain.test");
  assert.equal(throttled.statusCode, 429);
  assert.equal(throttled.json().code, "resend_cooldown");
  assert.ok(Number(throttled.headers["retry-after"]) >= 1);
  assert.equal(sent.length, 1);

  // 4d. After cooldown elapses -> 201, resends SAME active token
  clockMs += 60_001;
  const resent = await sendInvite("alice-private@secret-domain.test");
  assert.equal(resent.statusCode, 201);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].token, sent[0].token);

  // 4e. SMTP failure during resend -> 503, does not reset cooldown
  clockMs += 60_001;
  shouldFailSmtp = true;
  const failedResend = await sendInvite("alice-private@secret-domain.test");
  assert.equal(failedResend.statusCode, 503);
  assert.equal(failedResend.json().code, "activation_email_failed");
  shouldFailSmtp = false;
  const immediateRecovery = await sendInvite("alice-private@secret-domain.test");
  assert.equal(immediateRecovery.statusCode, 201);
  assert.equal(sent.length, 3);

  // 4f. Expired token renews cleanly after cooldown
  tokens.get("alice-private@secret-domain.test")!.expired = true;
  clockMs += 60_001;
  const renewed = await sendInvite("alice-private@secret-domain.test");
  assert.equal(renewed.statusCode, 201);
  assert.equal(sent.length, 4);
  assert.equal(sent[3].token, "tok_alice-private@secret-domain.test_renewed");

  // 4g. Existing user returns 409 email_taken even if recently invited
  existingUsers.add("alice-private@secret-domain.test");
  const taken = await sendInvite("alice-private@secret-domain.test");
  assert.equal(taken.statusCode, 409);
  assert.equal(taken.json().code, "email_taken");

  // 4h. Logs must NEVER contain the raw email address
  const allLogs = logLines.join("\n");
  assert.equal(allLogs.includes("alice-private@secret-domain.test"), false, "Raw email leaked into logs!");
  assert.equal(allLogs.includes("tok_alice-private"), false, "Activation token leaked into logs!");
  assert.ok(allLogs.includes("***@secret-domain.test"), "Expected redacted email recipient in logs");
} finally {
  await inviteApp.close();
}

console.log("Onboarding, RFC 8414 OAuth discovery, and invite resend verification passed.");
