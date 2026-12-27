import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import Fastify from "fastify";
import { resolvePublicUrls } from "../src/lib/public-urls.js";
import { registerBrowserOrigins } from "../src/lib/cors-origins.js";

const local = resolvePublicUrls({});
assert.equal(local.frontendUrl, "http://localhost:3000");
assert.equal(local.betterAuthUrl, local.frontendUrl);
assert.equal(local.mcpPublicBaseUrl, local.frontendUrl + "/api/mcp");
assert.equal(local.siteUrl, null);
assert.deepEqual([...local.authOrigins], [local.frontendUrl, "http://127.0.0.1:3000", "http://[::1]:3000"]);
for (const frontend of ["http://[::1]:3000", "http://127.0.0.1:5296", "https://demo.example.test"]) {
  const demo = resolvePublicUrls({ BEANPILOT_DEMO: "1", FRONTEND_URL: frontend, BETTER_AUTH_URL: frontend });
  assert.deepEqual([...demo.browserOrigins], [frontend]);
  assert.equal(demo.mcpOAuthEnabled, true);
}
const demoOrigin = "http://site.example.test:3000";
const lanDemo = { BEANPILOT_DEMO: "1", FRONTEND_URL: demoOrigin, BETTER_AUTH_URL: demoOrigin };
assert.throws(() => resolvePublicUrls(lanDemo), /ALLOW_INSECURE_HTTP/);
const guest = resolvePublicUrls({ ...lanDemo, ALLOW_INSECURE_HTTP: "true" });
assert.deepEqual([...guest.browserOrigins], [demoOrigin]);
assert.deepEqual([...guest.authOrigins], [demoOrigin]);
assert.equal(guest.siteUrl, null);
assert.equal(guest.mcpOAuthEnabled, false);
const dev = {
  FRONTEND_URL: "http://app.example.test:3000", SITE_URL: "http://site.example.test:3000",
  MCP_ENABLED: "true", ALLOW_INSECURE_HTTP: "true", MCP_ALLOW_INSECURE_HTTP: "true",
};
assert.equal(resolvePublicUrls(dev).mcpOAuthEnabled, false);
assert.throws(() => resolvePublicUrls({ ...dev, MCP_ALLOW_INSECURE_HTTP: "false" }), /MCP_PUBLIC_BASE_URL/);
assert.throws(() => resolvePublicUrls({ ...dev, ALLOW_INSECURE_HTTP: "false" }), /FRONTEND_URL/);

for (const name of ["FRONTEND_URL", "SITE_URL", "BETTER_AUTH_URL", "MCP_PUBLIC_BASE_URL"]) {
  for (const value of [
    "https://user:invalid@example.test", "https://@example.test", "https://*.test",
    "https://example.test?", "https://example.test#", "https:\\example.test", "https:example.test",
    "//example.test", "javascript:alert(1)", "file:///tmp", "http://127.0.0.1.evil.test",
    "http://127.1", "http://[::2]", "https://site.test\n", "http://localhost:0", "https://%2a.test",
    ...(name === "MCP_PUBLIC_BASE_URL" ? [] : ["https://example.test/path", "https://example.test/.."]),
  ]) {
    assert.throws(() => resolvePublicUrls({ [name]: value, MCP_ENABLED: "true" }), (error: Error) =>
      error.message.includes(name) && !error.message.includes(value));
  }
}
assert.throws(() => resolvePublicUrls({ BETTER_AUTH_TRUSTED_ORIGINS: "*" }), /BETTER_AUTH_TRUSTED_ORIGINS/);

const appOrigin = "https://books.example.test:8443";
const siteOrigin = "https://site.example.org";
const issuer = "https://auth.example.test";
const resource = "https://tools.example.test:9443/public/mcp";
Object.assign(process.env, {
  OPENAI_API_KEY: "synthetic", BEANPILOT_PERSONAL_MODELS: "0",
  NODE_ENV: "test", FRONTEND_URL: appOrigin + "/", SITE_URL: siteOrigin, BETTER_AUTH_URL: issuer + "/",
  BETTER_AUTH_TRUSTED_ORIGINS: appOrigin, BETTER_AUTH_SECRET: randomBytes(32).toString("base64url"),
  // Avoid the provider's PostgreSQL seed. Full OAuth runs in verify:mcp-postgres.
  MCP_ENABLED: "false", MCP_PUBLIC_BASE_URL: resource, BEANPILOT_DEMO: "0",
  DATABASE_URL: "postgresql://localhost:1/unreachable",
});
const { config } = await import("../src/config.js");
const { auth } = await import("../src/lib/auth.js");
const { default: authRoutes } = await import("../src/routes/auth.js");
const { default: appRoutes } = await import("../src/routes/app.js");
const { validateOAuthSetup } = await import("../src/services/mcp-oauth-management.js");
const { closePool } = await import("../src/db/pool.js");
const resourceOrigin = new URL(resource).origin;
const context = await auth.$context;
for (const origin of [appOrigin, issuer]) assert(context.isTrustedOrigin(origin + "/reset-password"));
for (const origin of [siteOrigin, resourceOrigin, local.frontendUrl, "https://evil.test", "https://books.example.test"]) {
  assert(!context.isTrustedOrigin(origin + "/callback"));
}
const client = { name: "Desktop", client_type: "public", access: "read" };
for (const redirect_uri of ["https://client.test/callback", "http://[::1]:4000/callback", "http://127.0.0.1:4321/"]) {
  assert.equal(validateOAuthSetup({ ...client, redirect_uri }).callback, redirect_uri);
}
for (const redirect_uri of [
  "javascript:alert(1)", "http://client.test/cb", "//client.test", "https:client.test", "https:\\client.test",
  "https://user@client.test", "https://client.test/cb#", "http://127.0.0.1.evil.test", "http://127.1:4000/cb",
]) assert.throws(() => validateOAuthSetup({ ...client, redirect_uri }), /INVALID_CALLBACK_URL/);
assert.throws(() => validateOAuthSetup({ ...client, client_type: "cloud", redirect_uri: "http://localhost/cb" }));

const app = Fastify({ trustProxy: true });
await registerBrowserOrigins(app, config);
await app.register(appRoutes);
await app.register(authRoutes, {
  isMcpOAuthEnabled: () => true,
  authHandler: async (req: Request) => Response.json({
    origin: new URL(req.url).origin, host: req.headers.get("host"),
    proto: req.headers.get("x-forwarded-proto"), forwarded: req.headers.get("x-forwarded-host"),
  }),
});
let calls = 0;
app.post("/invite-requests", async () => ({ calls: ++calls }));
app.post("/mutation", async () => ({ calls: ++calls }));
const preflight = (origin: string, url: string) => app.inject({ method: "OPTIONS", url, headers: {
  origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type",
} });
try {
  const proxy = { host: "untrusted.test", "x-forwarded-host": "malicious.example", "x-forwarded-proto": "http" };
  assert.deepEqual((await app.inject({ method: "GET", url: "/app/mode", headers: proxy })).json(), { mode: "hosted" });
  const flags = { showContextInspector: config.showContextInspector, enableChatAttachments: config.enableChatAttachments };
  assert.deepEqual((await app.inject({ method: "GET", url: "/app/feature-flags" })).json(), flags);
  const capabilities = () => app.inject({ method: "GET", url: "/app/capabilities", headers: { origin: appOrigin } });
  const getSession = auth.api.getSession;
  const mcpEnabled = config.mcpEnabled;
  try {
    Object.assign(auth.api, { getSession: async () => null });
    assert.equal((await capabilities()).statusCode, 401);
    Object.assign(auth.api, { getSession: async () => ({ user: { id: "fixture" }, session: { userId: "fixture" } }) });
    for (const enabled of [false, true]) {
      Object.assign(config, { mcpEnabled: enabled });
      const result = await capabilities();
      assert.equal(result.statusCode, 200);
      assert.equal(result.headers["cache-control"], "no-store");
      assert.deepEqual(result.json(), {
        hasBuiltinModel: true, canApprove: true, canManageModels: false, hasModelSettings: false,
        ...flags, canCreateConversation: true, canReadConversations: true, canManageConnections: enabled,
      });
    }
  } finally {
    Object.assign(auth.api, { getSession });
    Object.assign(config, { mcpEnabled });
  }
  assert.equal((await app.inject({ method: "GET", url: "/app/standalone-workspace", headers: proxy })).statusCode, 404);
  const info = await app.inject({ method: "GET", url: "/app/origins", headers: proxy });
  assert.deepEqual(info.json(), { appOrigin, siteOrigin });
  assert.equal(info.headers["cache-control"], "no-store");
  for (const url of ["/.well-known/oauth-authorization-server/api/auth", "/api/auth/oauth2/authorize"]) {
    const metadata = await app.inject({ method: "GET", url, headers: proxy });
    assert.equal(metadata.statusCode, 200);
    assert.deepEqual(metadata.json(), { origin: issuer, host: new URL(issuer).host, proto: null, forwarded: null });
  }
  assert.equal(config.mcpPublicBaseUrl, resource);
  const invitation = await preflight(siteOrigin, "/invite-requests");
  assert.equal(invitation.statusCode, 204);
  assert.equal(invitation.headers["access-control-allow-origin"], siteOrigin);
  assert.equal(invitation.headers["access-control-allow-credentials"], undefined);
  assert.equal((await preflight(appOrigin, "/mutation")).headers["access-control-allow-credentials"], "true");
  assert.equal((await preflight(issuer, "/api/auth/sign-in/email")).statusCode, 204);
  const siteLogin = await app.inject({ method: "POST", url: "/api/auth/sign-in/email", headers: { origin: siteOrigin }, payload: {} });
  assert.equal(siteLogin.statusCode, 403);
  assert.equal(siteLogin.headers["access-control-allow-origin"], undefined);
  for (const origin of [issuer, resourceOrigin, "https://site.example.org.evil.test", "https://books.example.test",
    "https://books.example.test:8444", "https://site.example.org/", "null", local.frontendUrl]) {
    const denied = await preflight(origin, "/invite-requests");
    assert.equal(denied.headers["access-control-allow-origin"], undefined);
    assert.equal(denied.statusCode, 403);
    const simple = await app.inject({ method: "POST", url: "/invite-requests", headers: { origin } });
    assert.equal(simple.statusCode, 403);
    assert.equal(simple.json().request_id, simple.headers["x-request-id"]);
  }
  for (const origin of [siteOrigin, resourceOrigin, issuer]) {
    assert.equal((await app.inject({ method: "POST", url: "/mutation", headers: { origin } })).statusCode, 403);
  }
  assert.equal(calls, 0);
  for (const origin of [undefined, appOrigin, siteOrigin]) {
    const sent = await app.inject({ method: "POST", url: "/invite-requests", headers: origin ? { origin } : {} });
    assert.equal(sent.statusCode, 200);
  }
  assert.equal(calls, 3);
  const bearer = await preflight(resourceOrigin, "/mcp/c/fixture");
  assert.equal(bearer.statusCode, 204);
  assert.equal(bearer.headers["access-control-allow-credentials"], undefined);
  assert.equal((await preflight(resourceOrigin, "/mcp/connections")).statusCode, 403);
  console.log("Public origin, OAuth, proxy, MCP and invitation verification passed.");
} finally {
  await app.close();
  await closePool();
}
