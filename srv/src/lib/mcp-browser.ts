import { randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { config } from "../config.js";

function csrfCookie(request: FastifyRequest): string | undefined {
  const part = request.headers.cookie?.split(";").map(value => value.trim()).find(value => value.startsWith("mcp_csrf="));
  const value = part?.slice("mcp_csrf=".length);
  return value && /^[A-Za-z0-9_-]{20,128}$/.test(value) ? value : undefined;
}

export function browserCsrfToken(request: FastifyRequest, reply: FastifyReply): string {
  const token = csrfCookie(request) ?? randomBytes(32).toString("base64url");
  const secure = config.frontendUrl.startsWith("https:") ? "; Secure" : "";
  reply.header("Set-Cookie", `mcp_csrf=${token}; Path=/; SameSite=Lax${secure}`);
  return token;
}

export function browserMutationError(request: FastifyRequest): string | null {
  const origin = request.headers.origin;
  if (!origin || !config.browserOrigins.has(origin) || request.headers["sec-fetch-site"] === "cross-site") {
    return "Browser origin is not trusted";
  }
  const cookie = csrfCookie(request);
  return cookie && cookie === request.headers["x-csrf-token"] ? null : "CSRF validation failed";
}
