import { config } from "../config.js";
import { ModelError, modelStatus } from "../services/personal-vault.js";
import { FastifyInstance } from "fastify";
import { getOrCreateRequestId, requestLogContext } from "../lib/logging.js";
import { requireAuth } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { ChatRequestApplicationService } from "../services/chat-request.js";

interface ChatBody {
  message: string;
  model_choice?: unknown;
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
      if (config.standalone && (!config.personalModels || (request.body.file_paths !== undefined &&
        (!Array.isArray(request.body.file_paths) || request.body.file_paths.length !== 0))
        || !request.body.model_choice || request.headers.authorization)) {
        return reply.code(403).send({ code: "model_unavailable", request_id: requestId });
      }
      const result = await chatRequests.handle({
        modelChoice: request.body.model_choice,
        userId: request.user!.id,
        requestId,
        message: request.body.message,
        contextId: request.body.context_id,
        filePaths: request.body.file_paths,
        clientRequestId: request.body.client_request_id,
        incrementalHistory: request.body.history_mode === "incremental",
        logger: app.log,
        logContext: requestLogContext(request, requestId),
      }).catch((error: unknown) => {
        if (!(error instanceof ModelError)) throw error;
        return { kind: "error" as const, statusCode: modelStatus[error.code],
          body: { code: error.code, detail: error.code, request_id: requestId } };
      });

      if (result.kind === "error") {
        reply.code(result.statusCode);
        return result.body;
      }

      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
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
