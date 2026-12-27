import type { FastifyReply, FastifyRequest } from "fastify";
import { config, RateLimitPolicyName } from "../config.js";
import {
  InMemoryRateLimiter,
  RateLimiter,
  RateLimitSubject,
  rateLimitSubjectHash,
} from "../services/rate-limit.js";
import {
  getOrCreateRequestId,
  logOperationalEvent,
  requestLogContext,
  safeError,
} from "../lib/logging.js";

const limiter = new InMemoryRateLimiter();

export function getRateLimiter(): RateLimiter {
  return limiter;
}

export function rateLimit(policyName: RateLimitPolicyName) {
  return async function rateLimitPreHandler(request: FastifyRequest, reply: FastifyReply) {
    const requestId = getOrCreateRequestId(request, reply);
    const policy = config.rateLimits[policyName];
    const subject = rateLimitSubject(request);

    try {
      const decision = await getRateLimiter().check({ policyName, policy, subject });
      const logFields = {
        ...requestLogContext(request, requestId),
        user_id: request.user?.id,
        rate_limit_policy: policyName,
        subject_type: subject.type,
        subject_hash: rateLimitSubjectHash(subject),
        limit: decision.limit,
        remaining: decision.remaining,
        reset_at: decision.resetAt.toISOString(),
      };

      if (decision.allowed) {
        logOperationalEvent(request.log, "debug", "rate_limit.allowed", logFields);
        return;
      }

      reply.header("Retry-After", String(decision.retryAfterSeconds));
      logOperationalEvent(request.log, "warn", "rate_limit.denied", {
        ...logFields,
        retry_after_seconds: decision.retryAfterSeconds,
      });
      reply.code(429).send({
        detail: "Too many requests. Please wait before trying again.",
        code: "rate_limited",
        request_id: requestId,
        retry_after_seconds: decision.retryAfterSeconds,
      });
    } catch (error) {
      logOperationalEvent(request.log, policy.failClosed ? "error" : "warn", "rate_limit.unavailable", {
        ...requestLogContext(request, requestId),
        user_id: request.user?.id,
        rate_limit_policy: policyName,
        fail_closed: policy.failClosed,
        ...safeError(error),
      });
      if (!policy.failClosed) return;
      reply.code(503).send({
        detail: "Request protection is temporarily unavailable. Please try again shortly.",
        code: "rate_limit_unavailable",
        request_id: requestId,
      });
    }
  };
}

function rateLimitSubject(request: FastifyRequest): RateLimitSubject {
  if (request.user?.id) {
    return { type: "user", key: request.user.id };
  }
  return { type: "ip", key: request.ip || "unknown" };
}
