import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { browserCsrfToken, browserMutationError } from "../lib/mcp-browser.js";
import { config } from "../config.js";
import { requireAuth } from "../middleware/auth.js";
import { getOrCreateRequestId, logOperationalEvent, requestLogContext } from "../lib/logging.js";
import {
  createMcpProposalLifecycleService, McpProposalError, ProposalLifecycleService, receiptReviewRevision,
} from "../services/mcp-proposals.js";

interface ProposalParams { id: string }
const approvalBody = z.strictObject({ idempotency_key: z.string().optional() });
const rejectionBody = z.strictObject({});

export interface McpProposalRoutesOptions {
  lifecycle?: ProposalLifecycleService;
}

/** Browser approval is deliberately a separate surface from MCP bearer auth. */
export default async function mcpProposalRoutes(app: FastifyInstance, options: McpProposalRoutesOptions = {}): Promise<void> {
  const lifecycle = options.lifecycle ?? createMcpProposalLifecycleService();
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Vary", "Cookie, Authorization");
    if (request.headers.authorization) {
      const requestId = getOrCreateRequestId(request, reply);
      return reply.code(401).send({ status: "error", error: { code: "BROWSER_SESSION_REQUIRED", message: "Browser session required", request_id: requestId } });
    }
  });
  app.addHook("preHandler", requireAuth);

  app.get<{ Params: ProposalParams }>("/mcp/proposals/:id", async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    const csrfToken = browserCsrfToken(request, reply);
    try {
      const proposal = await lifecycle.get(request.user!.id, request.params.id, undefined,
        { requestId, sessionId: request.session!.id });
      if (proposal.status !== "active") {
        // A status lookup may have waited for publication or revocation.
        proposal.review_revision = await receiptReviewRevision(request.user!.id, request.session!.id, proposal.id).catch(() => null);
      }
      if (!config.standalone && proposal.action_type !== "guide_change" && proposal.status === "active") {
        void lifecycle.warmReview(request.user!.id, request.params.id).catch(() => {
          logOperationalEvent(request.log, "warn", "mcp.proposal.review_preparation.failed", { request_id: requestId, reason: "preparation_unavailable" });
        });
      }
      return { status: "ok", proposal, csrf_token: csrfToken, request_id: requestId, now: new Date().toISOString() };
    } catch (error) {
      return sendProposalError(request, reply, requestId, error);
    }
  });

  app.post<{ Params: ProposalParams; Body: z.infer<typeof approvalBody> }>("/mcp/proposals/:id/approve", async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    const csrfError = browserMutationError(request);
    if (csrfError) {
      reply.code(403);
      return { status: "error", error: { code: "CSRF_ORIGIN_INVALID", message: csrfError, request_id: requestId } };
    }
    try {
      if (!approvalBody.safeParse(request.body ?? {}).success) {
        throw new McpProposalError("INVALID_PROPOSAL", "Approval accepts only an idempotency key", 400);
      }
      const result = await lifecycle.approve({
        ownerUserId: request.user!.id,
        proposalId: request.params.id,
        idempotencyKey: request.body?.idempotency_key ?? requestId,
        sessionId: request.session?.id,
        requestId,
      });
      logOperationalEvent(request.log, "info", "mcp.proposal.approve.completed", {
        ...requestLogContext(request, requestId),
        user_id: request.user!.id,
        proposal_id: request.params.id,
        operation_id: result.operation.id,
        operation_status: result.operation.status,
      });
      // A failure to retain the preview must never hide a successful receipt.
      const review_revision = await receiptReviewRevision(request.user!.id, request.session!.id, request.params.id).catch(() => null);
      reply.code(result.operation.status === "succeeded" ? 200 : 202);
      return { status: "ok", proposal: { ...result.proposal, review_revision }, operation: result.operation, request_id: requestId };
    } catch (error) {
      return sendProposalError(request, reply, requestId, error);
    }
  });

  app.post<{ Params: ProposalParams }>("/mcp/proposals/:id/undo", async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    if (browserMutationError(request)) {
      return reply.code(403).send({ status: "error", error: { code: "CSRF_ORIGIN_INVALID", request_id: requestId } });
    }
    try {
      if (!rejectionBody.safeParse(request.body ?? {}).success) {
        throw new McpProposalError("INVALID_PROPOSAL", "Undo accepts no arguments", 400);
      }
      const { proposal } = await lifecycle.undo(request.user!.id, request.params.id, requestId, request.session!.id);
      return { status: "ok", proposal, csrf_token: browserCsrfToken(request, reply), request_id: requestId };
    } catch (error) {
      return sendProposalError(request, reply, requestId, error);
    }
  });

  app.post<{ Params: ProposalParams }>("/mcp/proposals/:id/reject", async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    const csrfError = browserMutationError(request);
    if (csrfError) {
      reply.code(403);
      return { status: "error", error: { code: "CSRF_ORIGIN_INVALID", message: csrfError, request_id: requestId } };
    }
    try {
      if (!rejectionBody.safeParse(request.body ?? {}).success) {
        throw new McpProposalError("INVALID_PROPOSAL", "Rejection accepts no arguments", 400);
      }
      const proposal = await lifecycle.reject(request.user!.id, request.params.id);
      // Re-evaluate the same grant as a receipt lookup. Never return the dismissed payload.
      const review_revision = await receiptReviewRevision(request.user!.id, request.session!.id, proposal.id).catch(() => null);
      return { status: "ok", proposal: { ...proposal, review_revision }, request_id: requestId };
    } catch (error) {
      return sendProposalError(request, reply, requestId, error);
    }
  });
}

function sendProposalError(request: FastifyRequest, reply: FastifyReply, requestId: string, error: unknown) {
  if (error instanceof McpProposalError) {
    reply.code(error.statusCode);
    return { status: "error", error: { code: error.code, message: error.message, request_id: requestId } };
  }
  logOperationalEvent(request.log, "error", "mcp.proposal.request.failed", {
    ...requestLogContext(request, requestId),
    reason: "unexpected_proposal_error",
  });
  reply.code(500);
  return { status: "error", error: { code: "MCP_PROPOSAL_FAILED", message: "Proposal request failed", request_id: requestId } };
}
