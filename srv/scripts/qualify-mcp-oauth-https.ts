/**
 * Isolated HTTPS qualification for the Better Auth MCP OAuth provider.
 *
 * This script deliberately does not import the application auth/database
 * wiring. It creates a loopback HTTPS server with a memory adapter, an
 * ephemeral user/client/resource set, and a self-signed certificate. It is a
 * protocol qualification harness, not a dev-tenant or ledger test.
 *
 * Run with:
 *   npm run qualify:mcp-oauth:https
 *
 * The output is intentionally redacted: it reports statuses and invariant
 * results, never cookies, authorization codes, client IDs, tokens, or claims.
 */

import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { memoryAdapter } from "@better-auth/memory-adapter";
import { createMcpProtectedRequestHandler, mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins";

type HeaderMap = Record<string, string | string[] | undefined>;
type HttpResult = {
  status: number;
  headers: HeaderMap;
  body: string;
};

const scopes = ["openid", "profile", "email", "offline_access", "ledger:read", "ledger:propose", "ledger:execute"];
const resourceScopes = ["ledger:read", "ledger:propose", "ledger:execute"];
const oauthResourceScopes = [...scopes];

const evidence: Array<{ check: string; status: "passed" | "failed"; detail: string }> = [];
let trustedLoopbackCertificate: Buffer | undefined;

function record(check: string, passed: boolean, detail: string): void {
  evidence.push({ check, status: passed ? "passed" : "failed", detail });
  console.log(JSON.stringify({ check, status: passed ? "passed" : "failed", detail }));
}

function assertCondition(check: string, condition: boolean, detail: string): void {
  record(check, condition, detail);
  if (!condition) throw new Error(`qualification check failed: ${check}`);
}

function cookieHeader(result: HttpResult): string {
  const raw = result.headers["set-cookie"];
  const values = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return values.map((value) => value.split(";", 1)[0]).join("; ");
}

function parseJson(body: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(body);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected JSON object");
  return parsed as Record<string, unknown>;
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const segment = token.split(".")[1];
  if (!segment) throw new Error("access token is not a JWT");
  const parsed: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("JWT payload is not an object");
  return parsed as Record<string, unknown>;
}

async function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function toWebRequest(request: IncomingMessage, origin: string): Promise<Request> {
  const body = await readRequestBody(request);
  const url = new URL(request.url ?? "/", origin);
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const method = request.method ?? "GET";
  return new Request(url, {
    method,
    headers,
    ...(method === "GET" || method === "HEAD" ? {} : { body }),
  });
}

async function sendWebResponse(response: Response, reply: ServerResponse): Promise<void> {
  reply.statusCode = response.status;
  response.headers.forEach((value, key) => reply.setHeader(key, value));
  reply.end(await response.arrayBuffer().then((value) => Buffer.from(value)));
}

async function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function request(origin: string, path: string, options: {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  redirect?: "manual";
} = {}): Promise<HttpResult> {
  const url = new URL(path, origin);
  return new Promise<HttpResult>((resolve, reject) => {
    const req = httpsRequest({
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method: options.method ?? "GET",
      headers: options.headers,
      ca: trustedLoopbackCertificate,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
      response.on("error", reject);
    });
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function findFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("could not allocate a loopback port");
  const port = address.port;
  await closeServer(server);
  return port;
}

function locationHeader(result: HttpResult): string {
  const location = result.headers.location;
  if (Array.isArray(location)) return location[0] ?? "";
  return location ?? "";
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value) throw new Error(`missing ${name}`);
  return value;
}

function formBody(values: Record<string, string>): string {
  return new URLSearchParams(values).toString();
}

async function main(): Promise<void> {
  const port = await findFreePort();
  const origin = `https://127.0.0.1:${port}`;
  // Native OAuth clients use the RFC 8252 loopback redirect form. The
  // authorization server itself remains HTTPS; no callback listener is
  // needed because the harness captures the redirect response.
  const redirectUri = `http://127.0.0.1:${port}/oauth-qualification/callback`;
  const baseResource = `${origin}/mcp`;
  const connectionA = `${baseResource}/c/qualification-a`;
  const connectionB = `${baseResource}/c/qualification-b`;
  const tempDir = await mkdtemp(join(tmpdir(), "beanpilot-mcp-oauth-"));
  const keyPath = join(tempDir, "key.pem");
  const certPath = join(tempDir, "cert.pem");
  const userEmail = `oauth-qualification-${randomUUID()}@example.invalid`;
  const password = randomBytes(24).toString("base64url");
  // The memory adapter expects every Better Auth model to exist up front;
  // rows are still ephemeral and never touch the application's PostgreSQL.
  const memoryDb: Record<string, unknown[]> = Object.fromEntries([
    "user", "session", "account", "verification", "oauthClient", "oauthResource",
    "oauthClientResource", "oauthRefreshToken", "oauthAccessToken", "oauthConsent",
    "oauthClientAssertion", "jwks",
  ].map((model) => [model, []]));
  const activeConnections = new Set([connectionA, connectionB]);

  try {
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-keyout", keyPath, "-out", certPath, "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ], { stdio: "ignore" });
    const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
    trustedLoopbackCertificate = cert;

    const auth = betterAuth({
      database: memoryAdapter(memoryDb),
      // Better Auth's base URL is the issuer origin; basePath carries the
      // public proxy prefix just as the production srv wiring does.
      baseURL: origin,
      basePath: "/api/auth",
      secret: randomBytes(32).toString("base64url"),
      emailAndPassword: { enabled: true },
      plugins: [
        jwt(),
        mcp({
          loginPage: `${origin}/login`,
          consentPage: `${origin}/consent`,
          resource: baseResource,
          scopes,
          accessTokenExpiresIn: 15 * 60,
          refreshTokenExpiresIn: 30 * 24 * 60 * 60,
          // A short overlap keeps the qualification deterministic; production
          // remains configured at 30 seconds in srv/src/lib/auth.ts.
          refreshTokenReuseInterval: 2,
          allowDynamicClientRegistration: false,
          clientRegistrationRequirePKCE: true,
          customAccessTokenClaims: async ({ resources }) => {
            const resource = resources?.find((candidate) => candidate === connectionA || candidate === connectionB);
            return resource ? { "https://beanpilot.dev/mcp_connection_id": resource.endsWith("qualification-a") ? "qualification-a" : "qualification-b" } : {};
          },
        }),
      ],
    });
    const authContext = await auth.$context;
    record("issuer context", Boolean(authContext.baseURL), `baseURL_path=${authContext.baseURL ? new URL(authContext.baseURL).pathname || "/" : "missing"}`);
    const jwksServer = createServer((request, reply) => {
      if (request.url !== "/jwks") {
        reply.statusCode = 404;
        reply.end();
        return;
      }
      void auth.handler(new Request(`${origin}/api/auth/jwks`, { method: "GET" }))
        .then((response) => sendWebResponse(response, reply))
        .catch(() => { reply.statusCode = 500; reply.end(); });
    });
    await new Promise<void>((resolve, reject) => jwksServer.listen(0, "127.0.0.1", () => resolve()).once("error", reject));
    const jwksAddress = jwksServer.address();
    if (!jwksAddress || typeof jwksAddress === "string") throw new Error("could not allocate JWKS loopback port");
    const jwksUrl = `http://127.0.0.1:${jwksAddress.port}/jwks`;

    const publicHandler = async (request: IncomingMessage, reply: ServerResponse): Promise<void> => {
      const pathname = new URL(request.url ?? "/", origin).pathname;
      if (pathname === "/mcp/.well-known/oauth-protected-resource"
        || pathname === "/mcp/.well-known/oauth-protected-resource/c/qualification-a"
        || pathname === "/mcp/.well-known/oauth-protected-resource/c/qualification-b"
        // Public reverse proxies commonly strip /api before forwarding. This
        // is the RFC 9728 path-aware form seen by a client on the public URL.
        || pathname === "/.well-known/oauth-protected-resource/api/mcp"
        || pathname === "/.well-known/oauth-protected-resource/api/mcp/c/qualification-a"
        || pathname === "/.well-known/oauth-protected-resource/api/mcp/c/qualification-b") {
        const resource = pathname.endsWith("qualification-a") ? connectionA : pathname.endsWith("qualification-b") ? connectionB : baseResource;
        const response = new Response(JSON.stringify({
          resource,
          authorization_servers: [`${origin}/api/auth`],
          bearer_methods_supported: ["header"],
          scopes_supported: resourceScopes,
        }), { headers: { "content-type": "application/json" } });
        await sendWebResponse(response, reply);
        return;
      }
      if (pathname.startsWith("/mcp/c/")) {
        const resource = pathname.endsWith("/qualification-a") ? connectionA : pathname.endsWith("/qualification-b") ? connectionB : "";
        if (!resource) {
          reply.statusCode = 404;
          reply.end();
          return;
        }
        const protectedHandler = createMcpProtectedRequestHandler({
          issuer: `${origin}/api/auth`,
          audience: resource,
          // The protected HTTPS origin remains certificate-verified. The
          // loopback-only JWKS helper avoids teaching global fetch to trust
          // this harness's self-signed certificate.
          jwksUrl,
          requiredScopes: ["ledger:read"],
        }, async (_protectedRequest, claims) => {
          const claim = claims["https://beanpilot.dev/mcp_connection_id"];
          if (!activeConnections.has(resource) || claim !== (resource === connectionA ? "qualification-a" : "qualification-b")) {
            return new Response(JSON.stringify({ error: "invalid_token" }), { status: 401, headers: { "content-type": "application/json" } });
          }
          return new Response(JSON.stringify({ status: "ok" }), { headers: { "content-type": "application/json" } });
        });
        const protectedRequest = await toWebRequest(request, origin);
        record("protected bearer transport", protectedRequest.headers.has("authorization"), `authorization_header=${protectedRequest.headers.has("authorization")}`);
        await sendWebResponse(await protectedHandler(protectedRequest), reply);
        return;
      }
      await sendWebResponse(await auth.handler(await toWebRequest(request, origin)), reply);
    };
    const server = createHttpsServer({ key, cert }, (request, reply) => {
      void publicHandler(request, reply).catch(() => {
        reply.statusCode = 500;
        reply.end(JSON.stringify({ error: "harness error" }));
      });
    });
    await new Promise<void>((resolve, reject) => server.listen(port, "127.0.0.1", () => resolve()).once("error", reject));

    try {
      const metadata = await request(origin, "/mcp/.well-known/oauth-protected-resource/c/qualification-a");
      const metadataBody = parseJson(metadata.body);
      assertCondition("RFC9728 connection metadata", metadata.status === 200 && metadataBody.resource === connectionA && Array.isArray(metadataBody.authorization_servers), "HTTP 200; resource and authorization server present");
      const pathAwareMetadata = await request(origin, "/.well-known/oauth-protected-resource/api/mcp/c/qualification-a");
      const pathAwareBody = parseJson(pathAwareMetadata.body);
      assertCondition("RFC9728 path-aware metadata", pathAwareMetadata.status === 200 && pathAwareBody.resource === connectionA, "public path-aware resource metadata resolves to connection A");
      const pathAwareBase = await request(origin, "/.well-known/oauth-protected-resource/api/mcp");
      const pathAwareBaseBody = parseJson(pathAwareBase.body);
      assertCondition("RFC9728 path-aware base metadata", pathAwareBase.status === 200 && pathAwareBaseBody.resource === baseResource, "public path-aware base metadata resolves to the MCP resource");

      const authMetadata = await request(origin, "/api/auth/.well-known/oauth-authorization-server");
      const authMetadataBody = parseJson(authMetadata.body);
      assertCondition("OAuth authorization-server discovery", authMetadata.status === 200 && authMetadataBody.authorization_endpoint === `${origin}/api/auth/oauth2/authorize` && authMetadataBody.token_endpoint === `${origin}/api/auth/oauth2/token`, "issuer endpoints discovered over HTTPS");
      const jwks = await request(origin, "/api/auth/jwks");
      assertCondition("JWKS endpoint", jwks.status === 200, `status=${jwks.status}; issuer verification key endpoint reachable`);

      const signup = await request(origin, "/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", origin },
        body: JSON.stringify({ name: "OAuth Qualification", email: userEmail, password }),
      });
      const sessionCookie = cookieHeader(signup);
      const signupSummary = (() => {
        try {
          const body = parseJson(signup.body);
          return `response_keys=${Object.keys(body).sort().join(",")}`;
        } catch { return "response_keys=non_json"; }
      })();
      assertCondition("isolated test session", signup.status >= 200 && signup.status < 300 && sessionCookie.length > 0, `status=${signup.status}; has_cookie=${sessionCookie.length > 0}; ${signupSummary}`);

      const clientResult = await auth.api.adminCreateOAuthClient({
        headers: new Headers({ cookie: sessionCookie }),
        body: {
          redirect_uris: [redirectUri],
          client_name: "BeanPilot OAuth qualification",
          token_endpoint_auth_method: "none",
          application_type: "native",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          require_pkce: true,
          scope: scopes.join(" "),
        },
      } as never).catch((error: unknown) => {
        const candidate = error as { name?: unknown; body?: Record<string, unknown>; status?: unknown; message?: unknown };
        const bodyKeys = candidate.body ? Object.keys(candidate.body).sort().join(",") : "none";
        throw new Error(`admin client failed: name=${String(candidate.name ?? "unknown")}; status=${String(candidate.status ?? "unknown")}; body_keys=${bodyKeys}`);
      }) as Record<string, unknown>;
      const clientId = requireString(clientResult.client_id, "client_id");
      const resourceA = await auth.api.adminCreateOAuthResource({
        headers: new Headers({ cookie: sessionCookie }),
        body: { identifier: connectionA, name: "Qualification A", allowedScopes: oauthResourceScopes, accessTokenTtl: 900, refreshTokenTtl: 86400 },
      } as never);
      const resourceB = await auth.api.adminCreateOAuthResource({
        headers: new Headers({ cookie: sessionCookie }),
        body: { identifier: connectionB, name: "Qualification B", allowedScopes: oauthResourceScopes, accessTokenTtl: 900, refreshTokenTtl: 86400 },
      } as never);
      assertCondition("isolated OAuth client/resources", Boolean(clientId && resourceA && resourceB), "client and two connection resources registered in memory only");
      await auth.api.adminLinkClientResource({ headers: new Headers({ cookie: sessionCookie }), params: { identifier: connectionA, client_id: clientId } } as never);
      await auth.api.adminLinkClientResource({ headers: new Headers({ cookie: sessionCookie }), params: { identifier: connectionB, client_id: clientId } } as never);

      const verifier = randomBytes(32).toString("base64url");
      const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
      const state = randomBytes(16).toString("base64url");
      const authorization = new URL(`${origin}/api/auth/oauth2/authorize`);
      authorization.search = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: scopes.join(" "),
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: connectionA,
      }).toString();
      const authorize = await request(origin, `${authorization.pathname}${authorization.search}`, { headers: { cookie: sessionCookie, accept: "text/html" } });
      const authorizeBody = (() => { try { return parseJson(authorize.body); } catch { return {}; } })();
      const consentLocation = locationHeader(authorize) || (typeof authorizeBody.url === "string" ? authorizeBody.url : "");
      const consentUrl = new URL(consentLocation, origin);
      // Better Auth signs the entire consent query; the BeanPilot consent
      // page forwards that raw query string as `oauth_query`.
      const oauthQuery = consentUrl.search.slice(1);
      const locationSummary = consentLocation ? `${consentUrl.pathname}; query_keys=${Array.from(consentUrl.searchParams.keys()).sort().join(",")}` : "none";
      const authorizeSummary = (() => { try { const body = parseJson(authorize.body); const target = typeof body.url === "string" ? new URL(body.url, origin) : null; return `body_keys=${Object.keys(body).sort().join(",")}; target=${target ? `${target.pathname}; query_keys=${Array.from(target.searchParams.keys()).sort().join(",")}` : "none"}`; } catch { return "body=non_json"; } })();
      assertCondition("S256 PKCE authorization and consent redirect", authorize.status >= 200 && authorize.status < 400 && Boolean(oauthQuery), `status=${authorize.status}; location=${locationSummary}; ${authorizeSummary}`);
      const consent = await request(origin, "/api/auth/oauth2/consent", {
        method: "POST",
        headers: { cookie: sessionCookie, "content-type": "application/json", accept: "application/json", origin },
        body: JSON.stringify({ accept: true, oauth_query: oauthQuery }),
      });
      const consentBody = parseJson(consent.body);
      const redirectCandidate = consentBody.redirect_uri ?? consentBody.url;
      const consentTarget = typeof redirectCandidate === "string" ? new URL(redirectCandidate, origin) : null;
      assertCondition("consent response shape", consent.status === 200 && typeof redirectCandidate === "string" && redirectCandidate.length > 0, `status=${consent.status}; keys=${Object.keys(consentBody).sort().join(",")}; target=${consentTarget ? `${consentTarget.pathname}; query_keys=${Array.from(consentTarget.searchParams.keys()).sort().join(",")}` : "none"}`);
      // Better Auth's fetch adapter may wrap redirects as `{url}` rather than
      // returning the endpoint's JSON `redirect_uri` field.
      if (typeof redirectCandidate !== "string" || !redirectCandidate) throw new Error(`consent did not return redirect: status=${consent.status}; keys=${Object.keys(consentBody).sort().join(",")}`);
      const redirect = redirectCandidate;
      const code = new URL(redirect).searchParams.get("code");
      assertCondition("consent completion", consent.status === 200 && Boolean(code) && new URL(redirect).searchParams.get("state") === state, "consent returned a state-bound authorization code");

      const tokenResponse = await request(origin, "/api/auth/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: formBody({ grant_type: "authorization_code", code: code ?? "", client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier, resource: connectionA }),
      });
      const tokenBody = parseJson(tokenResponse.body);
      const accessToken = requireString(tokenBody.access_token, "access_token");
      const refreshToken = requireString(tokenBody.refresh_token, "refresh_token");
      assertCondition("offline access scope retained", typeof tokenBody.scope === "string" && tokenBody.scope.split(" ").includes("offline_access"), `scope_tokens=${typeof tokenBody.scope === "string" ? tokenBody.scope.split(" ").sort().join(",") : "none"}`);
      const claims = decodeJwtPayload(accessToken);
      const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      assertCondition("PKCE token resource binding", tokenResponse.status === 200 && aud.includes(connectionA) && claims["https://beanpilot.dev/mcp_connection_id"] === "qualification-a", `access token audience and connection claim are bound to connection A; issuer_path=${typeof claims.iss === "string" ? new URL(claims.iss).pathname : "missing"}`);

      const wrongAudience = await request(origin, "/mcp/c/qualification-b", { headers: { authorization: `Bearer ${accessToken}` } });
      assertCondition("cross-connection audience denial", wrongAudience.status === 401, `status=${wrongAudience.status}; connection A token rejected by connection B resource`);
      const protectedCall = await request(origin, "/mcp/c/qualification-a", { headers: { authorization: `Bearer ${accessToken}` } });
      const protectedChallenge = typeof protectedCall.headers["www-authenticate"] === "string" ? protectedCall.headers["www-authenticate"] : "none";
      assertCondition("protected read call", protectedCall.status === 200, `status=${protectedCall.status}; challenge=${protectedChallenge}; connection A accepts its read-scoped token`);

      const rotated = await request(origin, "/api/auth/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: formBody({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, resource: connectionA, scope: scopes.join(" ") }),
      });
      const rotatedBody = parseJson(rotated.body);
      assertCondition("refresh response shape", rotated.status === 200 && typeof rotatedBody.refresh_token === "string", `status=${rotated.status}; keys=${Object.keys(rotatedBody).sort().join(",")}`);
      const rotatedRefresh = requireString(rotatedBody.refresh_token, "rotated_refresh_token");
      assertCondition("refresh rotation", rotated.status === 200 && rotatedRefresh !== refreshToken, "refresh token was rotated");

      const overlapReuse = await request(origin, "/api/auth/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: formBody({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, resource: connectionA, scope: scopes.join(" ") }),
      });
      assertCondition("refresh overlap retry", overlapReuse.status === 200, "old refresh token is accepted only within the configured short overlap window");
      await new Promise((resolve) => setTimeout(resolve, 2_200));
      const expiredReuse = await request(origin, "/api/auth/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: formBody({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, resource: connectionA, scope: scopes.join(" ") }),
      });
      assertCondition("refresh replay rejection", expiredReuse.status >= 400, "rotated refresh token rejected after overlap window");

      activeConnections.delete(connectionA);
      const revokedCall = await request(origin, "/mcp/c/qualification-a", { headers: { authorization: `Bearer ${accessToken}` } });
      assertCondition("connection revocation", revokedCall.status === 401, "subsequent protected call fails after connection revocation");

      // Exercise PKCE failure independently of the successful flow.
      const badVerifier = randomBytes(32).toString("base64url");
      const badChallenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(badVerifier))).toString("base64url");
      const badAuthorize = new URL(`${origin}/api/auth/oauth2/authorize`);
      badAuthorize.search = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, scope: scopes.join(" "), code_challenge: badChallenge, code_challenge_method: "S256", resource: connectionB }).toString();
      const badAuthResponse = await request(origin, `${badAuthorize.pathname}${badAuthorize.search}`, { headers: { cookie: sessionCookie, accept: "text/html" } });
      const badAuthBody = (() => { try { return parseJson(badAuthResponse.body); } catch { return {}; } })();
      const badConsentUrl = locationHeader(badAuthResponse) || (typeof badAuthBody.url === "string" ? badAuthBody.url : "");
      const badConsentQuery = new URL(badConsentUrl, origin).search.slice(1);
      const badConsent = await request(origin, "/api/auth/oauth2/consent", { method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", accept: "application/json", origin }, body: JSON.stringify({ accept: true, oauth_query: badConsentQuery }) });
      const badConsentBody = parseJson(badConsent.body);
      const badRedirectCandidate = badConsentBody.redirect_uri ?? badConsentBody.url;
      assertCondition("bad PKCE consent setup", badConsent.status === 200 && typeof badRedirectCandidate === "string", `status=${badConsent.status}; keys=${Object.keys(badConsentBody).sort().join(",")}`);
      const badRedirect = new URL(requireString(badRedirectCandidate, "bad_redirect"));
      const badCode = badRedirect.searchParams.get("code") ?? "";
      const badToken = await request(origin, "/api/auth/oauth2/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: formBody({ grant_type: "authorization_code", code: badCode, client_id: clientId, redirect_uri: redirectUri, code_verifier: randomBytes(32).toString("base64url"), resource: connectionB }) });
      assertCondition("PKCE verifier rejection", badToken.status >= 400, "authorization code cannot be redeemed with a different verifier");
    } finally {
      await closeServer(server);
    }
    await closeServer(jwksServer);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }

  const failed = evidence.filter((entry) => entry.status === "failed");
  if (failed.length) throw new Error(`${failed.length} qualification checks failed`);
  console.log(JSON.stringify({ qualification: "passed", origin: "loopback-https", checks: evidence.length, data_store: "ephemeral-memory", ledger_access: false }));
}

main().catch((error: unknown) => {
  void error;
  console.error(JSON.stringify({ qualification: "failed", error: "see failed check above" }));
  process.exitCode = 1;
});
