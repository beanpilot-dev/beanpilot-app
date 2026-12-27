import { FastifyInstance } from "fastify";
import { hashPassword } from "better-auth/crypto";
import { v4 as uuid } from "uuid";
import { registerActivatedUser, userEmailExists } from "../db/activation-registration.js";
import {
  verifyActivationToken,
} from "../db/activation-tokens.js";
import { ensureDefaultWorkspace } from "../db/workspaces.js";
import { auth, AUTH_BASE_PATH } from "../lib/auth.js";
import { config } from "../config.js";
import { copyAuthResponseHeaders } from "../lib/auth-response.js";
import {
  getOrCreateRequestId,
  logOperationalEvent,
  requestLogContext,
} from "../lib/logging.js";
import { rateLimit } from "../middleware/rate-limit.js";

interface VerifyQuery {
  token?: string;
}

interface RegisterBody {
  token?: string;
  name?: string;
  password?: string;
  locale?: string;
}

export default async function activationRoutes(app: FastifyInstance) {
  app.get<{ Querystring: VerifyQuery }>(
    "/activation/verify",
    { preHandler: rateLimit("activation") },
    async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    try {
      const token = request.query.token?.trim();
      if (!token) {
        return reply.status(400).send({ valid: false, reason: "not_found" });
      }

      const result = await verifyActivationToken(token);
      if (!result.valid || !result.email) {
        return { valid: false, reason: result.reason ?? "not_found" };
      }

      return {
        valid: true,
        email: result.email,
        registered: await userEmailExists(result.email),
      };
    } catch (error) {
      logOperationalEvent(app.log, "error", "activation.verify.failed", {
        ...requestLogContext(request, requestId),
        error_type: error instanceof Error ? error.name || "Error" : "UnknownError",
        reason: "activation_verification_failed",
      });
      return reply.status(500).send({
        detail: "Could not verify invitation. Please try again.",
        code: "verification_failed",
        request_id: requestId,
      });
    }
    },
  );

  app.post<{ Body: RegisterBody }>(
    "/activation/register",
    { preHandler: rateLimit("activation") },
    async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    try {
      const token = request.body.token?.trim();
      const name = request.body.name?.trim();
      const password = request.body.password ?? "";
      const locale = request.body.locale?.trim() || null;

      if (!token || !name || !password) {
        return reply.status(400).send({
          detail: "Missing required activation fields.",
          code: "invalid_request",
          request_id: requestId,
        });
      }
      if (password.length < 8) {
        return reply.status(400).send({
          detail: "Password must be at least 8 characters.",
          code: "password_too_short",
          request_id: requestId,
        });
      }

      const verification = await verifyActivationToken(token);
      if (!verification.valid || !verification.email) {
        return reply.status(400).send({
          detail: "Activation token is invalid.",
          code: verification.reason ?? "not_found",
          request_id: requestId,
        });
      }

      const email = verification.email.trim().toLowerCase();
      if (await userEmailExists(email)) {
        return reply.status(409).send({
          detail: "An account with this email already exists.",
          code: "email_taken",
          request_id: requestId,
        });
      }

      const userId = uuid().replace(/-/g, "");
      try {
        const passwordHash = await hashPassword(password);
        const result = await registerActivatedUser({
          token,
          expectedEmail: email,
          userId,
          accountId: uuid().replace(/-/g, ""),
          name,
          passwordHash,
          locale,
        });
        if (result === "invalid_token") {
          const latest = await verifyActivationToken(token);
          return reply.status(400).send({
            detail: "Activation token is invalid.",
            code: latest.reason ?? "not_found",
            request_id: requestId,
          });
        }
        if (result === "email_taken") {
          return reply.status(409).send({
            detail: "An account with this email already exists.",
            code: "email_taken",
            request_id: requestId,
          });
        }
      } catch (error) {
        logOperationalEvent(app.log, "error", "activation.register.failed", {
          ...requestLogContext(request, requestId),
          error_type: error instanceof Error ? error.name || "Error" : "UnknownError",
          reason: "activation_registration_failed",
        });
        return reply.status(500).send({
          detail: "Could not create account.",
          code: "registration_failed",
          request_id: requestId,
        });
      }

      try {
        await ensureDefaultWorkspace(userId, name, email);
        const url = new URL(`${AUTH_BASE_PATH}/sign-in/email`, config.betterAuthUrl);
        const signInRequest = new Request(url.toString(), {
          method: "POST",
          headers: authSignInHeaders(request.headers),
          body: JSON.stringify({ email, password }),
        });
        const authResponse = await auth.handler(signInRequest);

        if (!authResponse.ok) {
          logOperationalEvent(app.log, "error", "activation.auto_login.failed", {
            ...requestLogContext(request, requestId),
            user_id: userId,
            status_code: authResponse.status,
          });
          return reply.status(503).send({
            detail: "Account created, but automatic sign-in failed. Please sign in.",
            code: "auto_login_failed",
            request_id: requestId,
          });
        }

        reply.status(authResponse.status);
        copyAuthResponseHeaders(authResponse.headers, reply);

        logOperationalEvent(app.log, "info", "activation.register.complete", {
          ...requestLogContext(request, requestId),
          user_id: userId,
        });
        return reply.send(authResponse.body ? await authResponse.text() : null);
      } catch (error) {
        logOperationalEvent(app.log, "error", "activation.auto_login.failed", {
          ...requestLogContext(request, requestId),
          user_id: userId,
          error_type: error instanceof Error ? error.name || "Error" : "UnknownError",
          reason: "automatic_sign_in_failed",
        });
        return reply.status(503).send({
          detail: "Account created, but automatic sign-in failed. Please sign in.",
          code: "auto_login_failed",
          request_id: requestId,
        });
      }
    } catch (error) {
      logOperationalEvent(app.log, "error", "activation.register.failed", {
        ...requestLogContext(request, requestId),
        error_type: error instanceof Error ? error.name || "Error" : "UnknownError",
        reason: "activation_registration_failed",
      });
      return reply.status(500).send({
        detail: "Could not create account.",
        code: "registration_failed",
        request_id: requestId,
      });
    }
    },
  );
}

function authSignInHeaders(headers: Record<string, string | string[] | undefined>): Headers {
  const result = new Headers();
  result.set("content-type", "application/json");
  copyHeader(headers, result, "cookie");
  result.set("host", new URL(config.betterAuthUrl).host);
  copyHeader(headers, result, "origin");
  copyHeader(headers, result, "referer");
  copyHeader(headers, result, "user-agent");
  copyHeader(headers, result, "x-forwarded-for");
  return result;
}

function copyHeader(
  source: Record<string, string | string[] | undefined>,
  target: Headers,
  name: string,
): void {
  const value = source[name];
  if (Array.isArray(value)) {
    if (value[0]) target.set(name, value[0]);
  } else if (value) {
    target.set(name, value);
  }
}
