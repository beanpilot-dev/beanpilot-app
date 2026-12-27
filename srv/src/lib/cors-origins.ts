import cors from "@fastify/cors";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { getOrCreateRequestId } from "./logging.js";
import type { resolvePublicUrls } from "./public-urls.js";

type PublicUrls = ReturnType<typeof resolvePublicUrls>;

function allowsOrigin(request: FastifyRequest, urls: PublicUrls): boolean {
  const origin = request.headers.origin;
  if (origin === undefined || urls.browserOrigins.has(origin)) return true;
  const path = request.url.split("?", 1)[0];
  if (path.startsWith("/api/auth/")) return urls.authOrigins.has(origin);
  const method = request.method === "OPTIONS" ? request.headers["access-control-request-method"] : request.method;
  if (method === "POST" && path === "/invite-requests") return origin === urls.siteUrl;
  if (method === "POST" && /^\/mcp\/c\/[^/]+$/.test(path)) {
    return origin === new URL(urls.mcpPublicBaseUrl).origin;
  }
  return false;
}

export async function registerBrowserOrigins(app: FastifyInstance, urls: PublicUrls): Promise<void> {
  // CORS headers alone cannot stop a simple cross-origin POST from executing.
  app.addHook("onRequest", async (request, reply) => {
    if (!allowsOrigin(request, urls)) {
      return reply.code(403).send({
        detail: "Origin is not trusted", code: "csrf_origin_invalid", request_id: getOrCreateRequestId(request, reply),
      });
    }
  });
  await app.register(cors, {
    delegator: async (request: FastifyRequest) => {
      const origin = request.headers.origin;
      const credentials = origin !== undefined && urls.authOrigins.has(origin);
      return {
        origin: origin !== undefined,
        credentials,
        methods: credentials ? ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] : ["POST"],
        allowedHeaders: ["Content-Type", "Authorization", "MCP-Protocol-Version", "MCP-Method", "Accept", "Last-Event-ID", "X-Requested-With", "X-CSRF-Token", "X-BeanPilot-Owner-Epoch"],
        exposedHeaders: credentials ? ["X-BeanPilot-Owner-Epoch"] : [],
      };
    },
  });
}
