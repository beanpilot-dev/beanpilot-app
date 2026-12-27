import { createHash } from "node:crypto";
import { FastifyRequest, FastifyReply } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import { auth } from "../lib/auth.js";
import { config } from "../config.js";
import { getStandaloneOwner } from "../db/standalone.js";
import {
  getOrCreateRequestId,
  logOperationalEvent,
  requestLogContext,
} from "../lib/logging.js";

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
  emailVerified: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuthenticatedSession {
  id: string;
  userId: string;
  expiresAt: Date;
  ipAddress?: string | null;
  userAgent?: string | null;
}

declare module "fastify" {
  interface FastifyRequest {
    user?: AuthenticatedUser;
    session?: AuthenticatedSession;
    standaloneOwner?: NonNullable<Awaited<ReturnType<typeof getStandaloneOwner>>>;
  }
}

export async function requireAuth(request: FastifyRequest, reply: FastifyReply) {
  const requestId = getOrCreateRequestId(request, reply);
  const session = await auth.api.getSession({
    headers: fromNodeHeaders(request.headers) as Headers,
  });

  if (!session) {
    logOperationalEvent(request.log, "warn", "auth.session.missing", {
      ...(config.standalone ? { request_id: requestId } : requestLogContext(request, requestId)),
      reason: "missing_or_expired_session",
    });
    reply.code(401).send({ detail: "Unauthorized", request_id: requestId });
    return;
  }

  if (config.standalone) {
    const owner = await getStandaloneOwner({ session: session.session });
    if (!owner || owner.userId !== session.user.id || owner.userId !== session.session.userId) {
      logOperationalEvent(request.log, "warn", "standalone.owner.denied", { request_id: requestId });
      reply.code(403).send({ detail: "Owner session required", request_id: requestId });
      return;
    }
    const epoch = createHash("sha256").update(JSON.stringify([
      session.session.id, owner.userId, owner.workspace.id, owner.binding,
    ])).digest("hex");
    reply.header("X-BeanPilot-Owner-Epoch", epoch).header("Cache-Control", "no-store");
    const previous = request.headers["x-beanpilot-owner-epoch"];
    if (previous !== undefined && previous !== epoch) {
      reply.code(409).send({ code: "model_conflict", request_id: requestId });
      return;
    }
    request.standaloneOwner = owner;
  }
  request.user = session.user as AuthenticatedUser;
  request.session = session.session as AuthenticatedSession;
  logOperationalEvent(request.log, "debug", "auth.session.valid", {
    ...(config.standalone ? { request_id: requestId } : requestLogContext(request, requestId)),
    user_id: request.user.id,
  });
}
