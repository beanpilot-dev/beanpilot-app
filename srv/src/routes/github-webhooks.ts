import type { FastifyInstance } from "fastify";
import { config } from "../config.js";
import { logOperationalEvent } from "../lib/logging.js";
import { processGitHubWebhook, verifyGitHubWebhookSignature } from "../services/github-webhooks.js";

interface WebhookHeaders {
  "x-hub-signature-256"?: string;
  "x-github-event"?: string;
  "x-github-delivery"?: string;
}

export default async function githubWebhookRoutes(app: FastifyInstance): Promise<void> {
  // Keep GitHub's exact request bytes available for HMAC verification.
  app.addContentTypeParser("application/json", { parseAs: "buffer", bodyLimit: 1024 * 1024 }, (_request, body, done) => done(null, body));

  app.post<{ Headers: WebhookHeaders; Body: Buffer }>("/webhooks/github", async (request, reply) => {
    const rawBody = request.body;
    if (!Buffer.isBuffer(rawBody) || !verifyGitHubWebhookSignature(rawBody, request.headers["x-hub-signature-256"], config.githubAppWebhookSecret)) {
      logOperationalEvent(app.log, "warn", "github.webhook.signature_rejected", {});
      return reply.code(401).send({ error: "Invalid webhook signature" });
    }

    const event = request.headers["x-github-event"];
    const deliveryId = request.headers["x-github-delivery"];
    if (!event || !deliveryId || !/^[0-9a-f-]{16,64}$/i.test(deliveryId)) {
      return reply.code(400).send({ error: "Invalid webhook headers" });
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("invalid_payload");
    } catch {
      return reply.code(400).send({ error: "Invalid webhook payload" });
    }
    // Ignore authenticated event types this endpoint does not consume so an
    // arbitrary header value cannot enter structured operational logs.
    if (!["installation", "installation_repositories", "github_app_authorization"].includes(event)) {
      return reply.code(202).send({ accepted: true });
    }

    try {
      await processGitHubWebhook({
        event,
        action: typeof payload.action === "string" ? payload.action : "",
        deliveryId,
        payload,
      });
    } catch {
      logOperationalEvent(app.log, "error", "github.webhook.processing_failed", { delivery_id: deliveryId, event });
      return reply.code(500).send({ error: "Webhook processing failed" });
    }
    return reply.code(202).send({ accepted: true });
  });
}
