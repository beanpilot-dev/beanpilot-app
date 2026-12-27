import { FastifyInstance } from "fastify";
import {
  createActivationToken,
  findActiveActivationToken,
  renewExpiredActivationToken,
} from "../db/activation-tokens.js";
import { userEmailExists } from "../db/activation-registration.js";
import { isUniqueConstraintViolation } from "../db/errors.js";
import { createInviteRequest, inviteRequestEmailExists } from "../db/invite-requests.js";
import { sendActivationEmail } from "../services/activation.js";
import { redactEmailRecipient } from "../services/email.js";
import {
  getOrCreateRequestId,
  logOperationalEvent,
  requestLogContext,
} from "../lib/logging.js";
import { rateLimit } from "../middleware/rate-limit.js";

const GETTING_STARTED_VALUES = new Set(["maintain_github", "local_or_other", "new_to_beancount"]);
const DEFAULT_RESEND_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_ENTRIES = 2000;

interface InviteRequestBody {
  email?: string;
  getting_started?: string;
  help_with?: string;
  locale?: string;
  agreed_terms?: boolean;
  beta_updates?: boolean;
}

export interface InviteRequestRouteOptions {
  sendActivationEmail?: typeof sendActivationEmail;
  resendCooldownMs?: number;
  now?: () => number;
  userEmailExists?: typeof userEmailExists;
  inviteRequestEmailExists?: typeof inviteRequestEmailExists;
  createInviteRequest?: typeof createInviteRequest;
  createActivationToken?: typeof createActivationToken;
  renewExpiredActivationToken?: typeof renewExpiredActivationToken;
  findActiveActivationToken?: typeof findActiveActivationToken;
}

export default async function inviteRequestRoutes(
  app: FastifyInstance,
  options: InviteRequestRouteOptions = {},
) {
  const deliverActivationEmail = options.sendActivationEmail ?? sendActivationEmail;
  const resendCooldownMs = options.resendCooldownMs ?? DEFAULT_RESEND_COOLDOWN_MS;
  const now = options.now ?? (() => Date.now());
  const checkUserEmailExists = options.userEmailExists ?? userEmailExists;
  const checkInviteRequestEmailExists = options.inviteRequestEmailExists ?? inviteRequestEmailExists;
  const insertInviteRequest = options.createInviteRequest ?? createInviteRequest;
  const insertActivationToken = options.createActivationToken ?? createActivationToken;
  const renewExpired = options.renewExpiredActivationToken ?? renewExpiredActivationToken;
  const findActive = options.findActiveActivationToken ?? findActiveActivationToken;

  const resendCooldownUntil = new Map<string, number>();
  const inFlightEmails = new Set<string>();

  app.post<{ Body: InviteRequestBody }>(
    "/invite-requests",
    { preHandler: rateLimit("inviteRequest") },
    async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    const email = request.body.email?.trim().toLowerCase() ?? "";
    const gettingStarted = request.body.getting_started ?? "";
    const helpWith = normalizeOptionalText(request.body.help_with);
    const locale = normalizeOptionalText(request.body.locale);
    const agreedTerms = request.body.agreed_terms === true;
    const betaUpdates = request.body.beta_updates === true;

    if (!isValidEmail(email)) {
      return reply.status(400).send({
        detail: "Please enter a valid email address.",
        code: "invalid_email",
        request_id: requestId,
      });
    }
    if (!GETTING_STARTED_VALUES.has(gettingStarted)) {
      return reply.status(400).send({
        detail: "Please select how you are getting started.",
        code: "invalid_getting_started",
        request_id: requestId,
      });
    }
    if (!agreedTerms) {
      return reply.status(400).send({
        detail: "You must agree to the Terms and Privacy Notice.",
        code: "terms_required",
        request_id: requestId,
      });
    }

    try {
      if (await checkUserEmailExists(email)) {
        return reply.status(409).send({
          detail: "An account with this email already exists. Please sign in.",
          code: "email_taken",
          request_id: requestId,
        });
      }

      const currentTime = now();
      const cooldownUntil = resendCooldownUntil.get(email) ?? 0;
      if (inFlightEmails.has(email) || cooldownUntil > currentTime) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((Math.max(cooldownUntil, currentTime + 1000) - currentTime) / 1000),
        );
        logOperationalEvent(app.log, "info", "invite_request.activation_email.cooldown", {
          ...requestLogContext(request, requestId),
          recipient: redactEmailRecipient(email),
          retry_after_seconds: retryAfterSeconds,
        });
        return reply
          .status(429)
          .header("Retry-After", String(retryAfterSeconds))
          .send({
            detail: "An activation email was recently sent. Please wait a minute before requesting another.",
            code: "resend_cooldown",
            request_id: requestId,
          });
      }

      inFlightEmails.add(email);
      try {
        if (await checkInviteRequestEmailExists(email)) {
          const tokenRecord = (await renewExpired(email)) ?? (await findActive(email));
          if (!tokenRecord) {
            return reply.status(409).send({
              detail: "This email has already requested an invite.",
              code: "duplicate_email",
              request_id: requestId,
            });
          }
          try {
            await deliverActivationEmail(email, tokenRecord.token, locale, app.log);
            recordResendCooldown(resendCooldownUntil, email, now() + resendCooldownMs, now());
            logOperationalEvent(app.log, "info", "invite_request.activation_email.resent", {
              ...requestLogContext(request, requestId),
              recipient: redactEmailRecipient(email),
            });
            return reply.status(201).send({ message: "Activation email sent." });
          } catch (error) {
            logOperationalEvent(app.log, "error", "invite_request.activation_email.failed", {
              ...requestLogContext(request, requestId),
              recipient: redactEmailRecipient(email),
              error_type: error instanceof Error ? error.name || "Error" : "UnknownError",
              reason: "activation_email_send_failed",
            });
            return reply.status(503).send({
              detail: "Could not send activation email right now. Please try again shortly.",
              code: "activation_email_failed",
              request_id: requestId,
            });
          }
        }

        const inviteId = await insertInviteRequest({
          email,
          gettingStarted,
          helpWith,
          locale,
          agreedTerms,
          betaUpdates,
        });
        const activation = await insertActivationToken(email);
        logOperationalEvent(app.log, "info", "invite_request.created", {
          ...requestLogContext(request, requestId),
          invite_request_id: inviteId,
          recipient: redactEmailRecipient(email),
          getting_started: gettingStarted,
          has_help_with: Boolean(helpWith),
          beta_updates: betaUpdates,
        });

        try {
          await deliverActivationEmail(email, activation.token, locale, app.log);
          recordResendCooldown(resendCooldownUntil, email, now() + resendCooldownMs, now());
          logOperationalEvent(app.log, "info", "invite_request.activation_email.sent", {
            ...requestLogContext(request, requestId),
            invite_request_id: inviteId,
            recipient: redactEmailRecipient(email),
          });
        } catch (error) {
          logOperationalEvent(app.log, "error", "invite_request.activation_email.failed", {
            ...requestLogContext(request, requestId),
            invite_request_id: inviteId,
            recipient: redactEmailRecipient(email),
            error_type: error instanceof Error ? error.name || "Error" : "UnknownError",
            reason: "activation_email_send_failed",
          });
          return reply.status(503).send({
            detail: "Could not send activation email right now. Please try again shortly.",
            code: "activation_email_failed",
            request_id: requestId,
          });
        }

        return reply.status(201).send({ message: "Activation email sent." });
      } finally {
        inFlightEmails.delete(email);
      }
    } catch (error) {
      if (isUniqueConstraintViolation(error, "idx_invite_requests_email_unique")) {
        return reply.status(409).send({
          detail: "This email has already requested an invite.",
          code: "duplicate_email",
          request_id: requestId,
        });
      }
      logOperationalEvent(app.log, "error", "invite_request.create.failed", {
        ...requestLogContext(request, requestId),
        error_type: error instanceof Error ? error.name || "Error" : "UnknownError",
        reason: "invite_request_persistence_failed",
      });
      return reply.status(500).send({
        detail: "Could not submit invite request.",
        code: "invite_request_failed",
        request_id: requestId,
      });
    }
    },
  );
}

function recordResendCooldown(
  cooldownMap: Map<string, number>,
  email: string,
  untilMs: number,
  currentTimeMs: number,
): void {
  if (cooldownMap.size >= MAX_COOLDOWN_ENTRIES) {
    for (const [key, expiresAt] of cooldownMap) {
      if (expiresAt <= currentTimeMs) {
        cooldownMap.delete(key);
      }
    }
    while (cooldownMap.size >= MAX_COOLDOWN_ENTRIES) {
      const oldestKey = cooldownMap.keys().next().value;
      if (oldestKey === undefined) break;
      cooldownMap.delete(oldestKey);
    }
  }
  cooldownMap.set(email, untilMs);
}

function normalizeOptionalText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function isValidEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}
