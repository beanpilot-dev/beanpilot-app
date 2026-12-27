import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import { fromNodeHeaders } from "better-auth/node";
import { config } from "../config.js";
import { auth, AUTH_BASE_PATH } from "../lib/auth.js";
import { copyAuthResponseHeaders } from "../lib/auth-response.js";
import { getDb } from "../db/drizzle.js";
import { getStandaloneOwner } from "../db/standalone.js";
import { users } from "../db/schema.js";
import { requireAuth } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { consentContext, McpSetupError, withOAuthClientLock } from "../services/mcp-oauth-management.js";
import {
  getOrCreateRequestId,
  logOperationalEvent,
  requestLogContext,
  safeError,
} from "../lib/logging.js";

const BCP47_REGEX = /^[a-zA-Z]{1,8}(-[a-zA-Z0-9]{1,8})*$/;
const NORMALIZED_AUTH_BASE_PATH = AUTH_BASE_PATH.replace(/\/+$/, "");
const EXPECTED_ISSUER_SUFFIX = NORMALIZED_AUTH_BASE_PATH.replace(/^\/+/, "");

type WellKnownMetadataKind = "oauth-authorization-server" | "openid-configuration";

export interface AuthRouteOptions {
  authHandler?: typeof auth.handler;
  isMcpOAuthEnabled?: () => boolean;
}

function authHeaders(request: FastifyRequest): Headers {
  const headers = fromNodeHeaders(request.headers);
  headers.set("host", new URL(config.betterAuthUrl).host);
  headers.delete("forwarded");
  headers.delete("x-forwarded-host");
  headers.delete("x-forwarded-proto");
  return headers;
}

function resolveWellKnownTargetPath(
  kind: WellKnownMetadataKind,
  wildcardSuffix?: string,
): string | null {
  const normalizedSuffix = (wildcardSuffix ?? "").replace(/^\/+/, "").replace(/\/+$/, "");
  if (normalizedSuffix !== "" && normalizedSuffix !== EXPECTED_ISSUER_SUFFIX) {
    return null;
  }
  return kind === "oauth-authorization-server"
    ? `/.well-known/oauth-authorization-server${NORMALIZED_AUTH_BASE_PATH}`
    : `${NORMALIZED_AUTH_BASE_PATH}/.well-known/openid-configuration`;
}

export default async function authRoutes(app: FastifyInstance, options: AuthRouteOptions = {}) {
  const invokeAuthHandler = options.authHandler ?? ((req: Request) => auth.handler(req));
  const isMcpOAuthEnabled = options.isMcpOAuthEnabled ?? (() => config.mcpEnabled && config.mcpOAuthEnabled);

  async function handleWellKnownMetadata(
    kind: WellKnownMetadataKind,
    request: FastifyRequest,
    reply: FastifyReply,
    wildcardSuffix?: string,
  ) {
    const requestId = getOrCreateRequestId(request, reply);
    if (!isMcpOAuthEnabled()) {
      return reply.code(404).send({
        detail: "OAuth metadata is unavailable",
        request_id: requestId,
      });
    }
    const targetPath = resolveWellKnownTargetPath(kind, wildcardSuffix);
    if (!targetPath) {
      return reply.code(404).send({
        detail: "OAuth metadata not found",
        request_id: requestId,
      });
    }
    try {
      const url = new URL(targetPath, config.betterAuthUrl);
      const req = new Request(url.toString(), {
        method: request.method,
        headers: authHeaders(request),
      });
      const response = await invokeAuthHandler(req);
      reply.status(response.status);
      copyAuthResponseHeaders(response.headers, reply);
      logOperationalEvent(app.log, "debug", "auth.handler.complete", {
        ...requestLogContext(request, requestId),
        status_code: response.status,
      });
      return reply.send(response.body ? await response.text() : null);
    } catch (error) {
      logOperationalEvent(app.log, "error", "auth.handler.failed", {
        ...requestLogContext(request, requestId),
        ...safeError(error),
      });
      return reply.status(500).send({
        detail: "Internal authentication error",
        request_id: requestId,
      });
    }
  }

  // OAuth token endpoints use form encoding. Preserve the raw form for Better Auth.
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) => done(null, body));
  app.get(`${AUTH_BASE_PATH}/registration-status`, async () => ({
    openRegistration: config.allowOpenRegistration,
  }));

  // RFC 8414 and OpenID Connect Discovery root/path-aware metadata routes.
  app.get(
    "/.well-known/oauth-authorization-server",
    { preHandler: rateLimit("auth") },
    (request, reply) => handleWellKnownMetadata("oauth-authorization-server", request, reply),
  );
  app.get<{ Params: { "*": string } }>(
    "/.well-known/oauth-authorization-server/*",
    { preHandler: rateLimit("auth") },
    (request, reply) => handleWellKnownMetadata("oauth-authorization-server", request, reply, request.params["*"]),
  );
  app.get(
    "/.well-known/openid-configuration",
    { preHandler: rateLimit("auth") },
    (request, reply) => handleWellKnownMetadata("openid-configuration", request, reply),
  );
  app.get<{ Params: { "*": string } }>(
    "/.well-known/openid-configuration/*",
    { preHandler: rateLimit("auth") },
    (request, reply) => handleWellKnownMetadata("openid-configuration", request, reply, request.params["*"]),
  );

  app.patch<{ Body: { locale?: string } }>(
    "/user/locale",
    { preHandler: requireAuth },
    async (request, reply) => {
      const requestId = getOrCreateRequestId(request, reply);
      const locale = request.body?.locale?.trim();
      if (!locale) {
        return reply.status(400).send({
          detail: "locale is required",
          request_id: requestId,
        });
      }
      if (!BCP47_REGEX.test(locale)) {
        return reply.status(400).send({
          detail: "Invalid locale format",
          code: "invalid_locale",
          request_id: requestId,
        });
      }
      try {
        const db = getDb();
        await db
          .update(users)
          .set({ locale, updatedAt: new Date() })
          .where(eq(users.id, request.user!.id));
        logOperationalEvent(app.log, "info", "user.locale.updated", {
          ...requestLogContext(request, requestId),
          user_id: request.user!.id,
          has_locale: true,
        });
        return { locale, request_id: requestId };
      } catch (error) {
        logOperationalEvent(app.log, "error", "user.locale.update.failed", {
          ...requestLogContext(request, requestId),
          user_id: request.user!.id,
          ...safeError(error),
        });
        return reply.status(500).send({
          detail: "Could not update locale",
          request_id: requestId,
        });
      }
    },
  );

  app.route({
    method: ["GET", "POST"],
    url: `${AUTH_BASE_PATH}/*`,
    onRequest: config.standalone ? async (request, reply) => {
      const path = request.url.split("?", 1)[0];
      const allowed = (request.method === "GET" && path === AUTH_BASE_PATH + "/get-session")
        || (request.method === "POST" && (path === AUTH_BASE_PATH + "/sign-in/email" || path === AUTH_BASE_PATH + "/sign-out"));
      if (!allowed) {
        return reply.code(404).send({ detail: "Not found", request_id: getOrCreateRequestId(request, reply) });
      }
    } : undefined,
    preHandler: rateLimit("auth"),
    async handler(request, reply) {
      const requestId = getOrCreateRequestId(request, reply);
      // Client management goes through connection-owned wrappers with CSRF,
      // scope ceilings and immediate revocation, never the provider's generic UI APIs.
      const url = new URL(request.url, config.betterAuthUrl);
      if (url.origin !== config.betterAuthUrl || !url.pathname.startsWith(AUTH_BASE_PATH + "/")) {
        return reply.code(400).send({ detail: "Invalid authentication path", request_id: requestId });
      }
      const authPath = decodeURIComponent(url.pathname).slice(AUTH_BASE_PATH.length).replace(/\/+$/, "");
      if (authPath.startsWith("/admin/") || ["/oauth2/create-client", "/oauth2/update-client", "/oauth2/delete-client", "/oauth2/get-client", "/oauth2/get-clients", "/oauth2/client/rotate-secret"].includes(authPath)) {
        return reply.code(404).send({ detail: "Use connection access management", request_id: requestId });
      }
      try {
        const headers = authHeaders(request);
        if (authPath === "/oauth2/consent") {
          const session = await auth.api.getSession({ headers });
          if (!session) return reply.code(401).send({ detail: "Browser session required", request_id: requestId });
          const body = request.body as { oauth_query?: string } | undefined;
          try { await consentContext(session.user.id, headers, body?.oauth_query ?? ""); }
          catch { return reply.code(400).send({ detail: "Authorization request is unavailable", request_id: requestId }); }
        }
        const req = new Request(url.toString(), {
          method: request.method,
          headers,
          ...(request.body ? { body: typeof request.body === "string" ? request.body : JSON.stringify(request.body) } : {}),
        });
        const tokenClientId = typeof request.body === "string"
          ? new URLSearchParams(request.body).get("client_id")
          : (request.body as { client_id?: string } | undefined)?.client_id;
        const basicClientId = request.headers.authorization?.startsWith("Basic ")
          ? Buffer.from(request.headers.authorization.slice(6), "base64").toString().split(":", 1)[0] : null;
        const lockingClientId = tokenClientId ?? basicClientId;
        const response = authPath === "/oauth2/token" && typeof lockingClientId === "string"
          ? await withOAuthClientLock(lockingClientId, () => invokeAuthHandler(req)) : await invokeAuthHandler(req);

        if (config.standalone && authPath === "/get-session" && response.ok) {
          // A pre-existing session must not expose another account or refresh
          // its cookie, even if it predates the standalone deployment.
          const current = await response.clone().json() as { user?: { id?: string }; session?: { id: string; userId: string } } | null;
          if (current) {
            const owner = current.session && await getStandaloneOwner({ session: current.session });
            if (!owner || current.user?.id !== owner.userId || current.session?.userId !== owner.userId) {
              return reply.type("application/json").send("null");
            }
          }
        }
        reply.status(response.status);
        copyAuthResponseHeaders(response.headers, reply);
        logOperationalEvent(app.log, "debug", "auth.handler.complete", {
          ...requestLogContext(request, requestId),
          status_code: response.status,
        });
        return reply.send(response.body ? await response.text() : null);
      } catch (error) {
        if (error instanceof McpSetupError && error.code === "CLIENT_BUSY") return reply.code(503).header("Retry-After", "1").send({ error: "temporarily_unavailable", request_id: requestId });
        logOperationalEvent(app.log, "error", "auth.handler.failed", {
          ...requestLogContext(request, requestId),
          ...safeError(error),
        });
        return reply.status(500).send({
          detail: "Internal authentication error",
          request_id: requestId,
        });
      }
    },
  });
}
