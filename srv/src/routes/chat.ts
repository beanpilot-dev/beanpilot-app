import { config } from "../config.js";
import { ModelError, modelStatus } from "../services/personal-vault.js";
import { FastifyInstance } from "fastify";
import { getOrCreateRequestId, logOperationalEvent, requestLogContext } from "../lib/logging.js";
import { requireAuth } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { ChatRequestApplicationService } from "../services/chat-request.js";
import { browserCsrfToken, browserMutationError } from "../lib/mcp-browser.js";
import { chatGuide, guideConflict } from "../services/guide-context.js";
import { LedgerPreflightError } from "../services/ledger-guide.js";
import { ledgerDay } from "../services/ledger-calendar.js";

interface ChatBody {
  message: string;
  time_zone?: unknown;
  model_choice?: unknown;
  guide_client?: unknown;
  guide_binding?: unknown;
  guide_consent?: unknown;
  context_id?: string;
  file_paths?: string[];
  client_request_id?: string;
  history_mode?: "incremental";
}

export default async function chatRoutes(app: FastifyInstance): Promise<void> {
  const chatRequests = new ChatRequestApplicationService();
  app.addHook("preHandler", requireAuth);

  app.post<{ Body: ChatBody }>(
    "/chat",
    { preHandler: rateLimit("chat") },
    async (request, reply) => {
      const requestId = getOrCreateRequestId(request, reply);
      const asOf = ledgerDay(request.body.time_zone);
      if (!asOf) return reply.code(400).send({ code: "invalid_time_zone", request_id: requestId });
      if (config.standalone && (!config.personalModels || (request.body.file_paths !== undefined &&
        (!Array.isArray(request.body.file_paths) || request.body.file_paths.length !== 0))
        || !request.body.model_choice || request.headers.authorization)) {
        return reply.code(403).send({ code: "model_unavailable", request_id: requestId });
      }
      // Never upgrade the old UI's disabled checkbox into an implicit send.
      const guideClient = request.body.guide_client === 3;
      if (request.body.guide_consent !== undefined ||
        (request.body.guide_client !== undefined && !guideClient && request.body.guide_client !== true)) {
        return reply.code(409).send({ code: "model_guide_conflict", request_id: requestId });
      }
      if (guideClient && (config.demo || request.headers.authorization || browserMutationError(request))) {
        return reply.code(403).send({ code: "model_unauthorized", request_id: requestId });
      }
      const resolveGuide = guideClient ? async () => chatGuide(request.user!.id, requestId,
        request.body.model_choice, request.body.guide_binding, request.body.context_id).catch((error: unknown) => {
        if (error instanceof ModelError || (error instanceof LedgerPreflightError && error.reason === "BINDING_MISMATCH")) {
          guideConflict();
        }
        // A failed read must never fall back to a turn without its bound guide.
        throw error instanceof LedgerPreflightError ? error : new LedgerPreflightError();
      }) : undefined;
      const result = await chatRequests.handle({
        resolveGuide,
        allowToolDetails: !config.demo && !request.headers.authorization
          && request.session?.userId === request.user!.id,
        modelChoice: request.body.model_choice,
        userId: request.user!.id,
        requestId,
        asOf,
        message: request.body.message,
        contextId: request.body.context_id,
        filePaths: request.body.file_paths,
        clientRequestId: request.body.client_request_id,
        incrementalHistory: request.body.history_mode === "incremental",
        logger: app.log,
        logContext: requestLogContext(request, requestId),
      }).catch((error: unknown) => {
        if (error instanceof LedgerPreflightError) {
          const statusCode = error.reason === "REPO_AUTH_FAILED" ? 403 : 503;
          logOperationalEvent(app.log, "warn", "chat.ledger.preflight_failed", {
            request_id: requestId, status_code: statusCode, error_code: error.reason,
          });
          return { kind: "error" as const, statusCode, body: { code: error.reason, request_id: requestId } };
        }
        if (!(error instanceof ModelError)) throw error;
        return { kind: "error" as const, statusCode: modelStatus[error.code],
          body: { code: error.code, detail: error.code, request_id: requestId } };
      });

      if (result.kind === "error") {
        reply.code(result.statusCode);
        return result.body;
      }

      // A legacy client can start a fresh chat before opening any browser
      // settings or history. Include its first review token on the SSE response.
      if (!config.demo && !request.headers.authorization && !guideClient) {
        browserCsrfToken(request, reply);
        const cookie = reply.getHeader("set-cookie");
        if (cookie) reply.raw.setHeader("Set-Cookie", cookie);
      }
      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
        "X-Context-Id": result.contextId,
      });
      // The upstream SDK can consume heartbeats without producing chat events.
      // SSE comments keep the browser proxy open without touching run history.
      const heartbeat = setInterval(() => {
        if (!reply.raw.destroyed && !reply.raw.writableEnded && !reply.raw.writableNeedDrain) {
          reply.raw.write(": keep-alive\n\n");
        }
      }, 15_000);
      // Continue consuming the run for history recovery after a browser reload.
      const stopHeartbeat = () => clearInterval(heartbeat);
      reply.raw.once("close", stopHeartbeat);
      try {
        for await (const event of result.events) {
          reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
        }
        reply.raw.write("data: [DONE]\n\n");
      } finally {
        stopHeartbeat();
        reply.raw.off("close", stopHeartbeat);
        reply.raw.end();
      }
    },
  );
}

export { isLegacyAgentErrorChunk, normalizeActivityChunk } from "./chat-sse.js";
