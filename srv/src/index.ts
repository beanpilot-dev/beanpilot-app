import Fastify, { type FastifyRequest } from "fastify";
import multipart from "@fastify/multipart";
import { registerBrowserOrigins } from "./lib/cors-origins.js";
import approvalRoutes from "./routes/approvals.js";
import { createFollowupWorker } from "./services/approval-followups.js";
import { config, validateConfig } from "./config.js";
import { getPool, checkDatabaseConnection, closePool, verifyDatabaseSchema } from "./db/pool.js";
import { seedDevelopmentDatabase } from "./db/seed.js";
import { verifyDeploymentDatabase } from "./db/standalone.js";
import { sweepStandaloneProposals } from "./db/standalone-proposals.js";
import { pendingBodies } from "./lib/standalone-proposal-memory.js";
import healthRoutes from "./routes/health.js";
import { createRelay } from "./services/personal-relay.js";
import personalModelRoutes from "./routes/personal-model.js";
import modelSelectionRoutes from "./routes/model-selection.js";
import appRoutes from "./routes/app.js";
import authRoutes from "./routes/auth.js";
import activationRoutes from "./routes/activation.js";
import inviteRequestRoutes from "./routes/invite-requests.js";
import conversationRoutes from "./routes/conversations.js";
import chatRoutes from "./routes/chat.js";
import cacheWarmupRoutes from "./routes/cache-warmup.js";
import pendingActionRoutes from "./routes/pending-actions.js";
import accountRoutes from "./routes/accounts.js";
import uploadRoutes from "./routes/upload.js";
import githubRoutes from "./routes/github.js";
import ledgerAccessRoutes from "./routes/ledger-access.js";
import onboardingRoutes from "./routes/onboarding.js";
import adminRoutes from "./routes/admin.js";
import mcpConnectionRoutes from "./routes/mcp-connections.js";
import mcpProposalRoutes from "./routes/mcp-proposals.js";
import workspaceActivityRoutes from "./routes/workspace-activity.js";
import githubWebhookRoutes from "./routes/github-webhooks.js";
import { pruneExpiredWorkspaceActivity } from "./db/workspace-activity.js";
import { createMcpProposalLifecycleService, startMcpProposalMaintenance } from "./services/mcp-proposals.js";
import {
  getOrCreateRequestId,
  logOperationalEvent,
  requestLogContext,
  safeError,
} from "./lib/logging.js";

const app = Fastify({
  logger: true,
  disableRequestLogging: true,
  trustProxy: config.demo ? 1 : config.trustProxy,
  ...(config.demo && { bodyLimit: 8192 }),
});

function httpContext(request: FastifyRequest, requestId: string) {
  if (config.demo || config.standalone) return { request_id: requestId, method: request.method, path: request.routeOptions.url ?? "unknown" };
  return requestLogContext(request, requestId);
}

app.addHook("onRequest", async (request, reply) => {
  if (config.demo) delete request.headers["x-request-id"];
  const requestId = getOrCreateRequestId(request, reply);
  logOperationalEvent(app.log, "info", "http.request.start", {
    ...httpContext(request, requestId),
  });
});

app.addHook("onResponse", async (request, reply) => {
  const requestId = getOrCreateRequestId(request);
  logOperationalEvent(app.log, "info", "http.request.end", {
    ...httpContext(request, requestId),
    status_code: reply.statusCode,
  });
});

app.addHook("onError", async (request, _reply, error) => {
  const requestId = getOrCreateRequestId(request);
  logOperationalEvent(app.log, "error", "http.request.error", {
    ...httpContext(request, requestId),
    ...(config.standalone || request.routeOptions.url?.startsWith("/models") ? { reason: "request_failed" } : safeError(error)),
  });
});

// Plugins
validateConfig(app.log);
await registerBrowserOrigins(app, config);
if (!config.demo && !config.standalone) await app.register(multipart, { limits: { fileSize: 2 * 1024 * 1024 } });

await checkDatabaseConnection();
await verifyDatabaseSchema();
await verifyDeploymentDatabase();
if (!config.demo) {
  // Retain review and selection recovery when an operator disables personal models.
  config.modelHistory.present = Boolean((await getPool().query(`
    SELECT 1 WHERE EXISTS (SELECT FROM model_selections)
      OR EXISTS (SELECT FROM personal_model_credentials)
      OR EXISTS (SELECT FROM conversations WHERE standalone_binding_id IS NOT NULL)`)).rowCount);
}
if (!config.demo) await sweepStandaloneProposals(true);
if (config.standalone) {
  const { recoverStandaloneChat } = await import("./services/pending-action-history.js");
  await recoverStandaloneChat();
}
if (config.demo) {
  const { installGuestAccess } = await import("./guest.js");
  await installGuestAccess(app);
} else if (config.standalone) {
  app.setErrorHandler((error, request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    const invalid = (error as { statusCode?: number }).statusCode === 400;
    return reply.code(invalid ? 400 : 503).send({
      detail: invalid ? "Invalid request" : "Service unavailable", request_id: requestId,
    });
  });
  app.setNotFoundHandler((request, reply) =>
    reply.code(404).send({ detail: "Not found", request_id: getOrCreateRequestId(request, reply) }));
  await app.register(authRoutes);
  if (config.mcpEnabled) {
    await app.register(mcpConnectionRoutes);
    await app.register(mcpProposalRoutes);
  }
} else {
  await seedDevelopmentDatabase();
  await app.register(activationRoutes);
  await app.register(inviteRequestRoutes);
  await app.register(authRoutes);
  await app.register(cacheWarmupRoutes);
  if (config.enableChatAttachments) await app.register(uploadRoutes);
  await app.register(githubRoutes);
  await app.register(onboardingRoutes);
  await app.register(adminRoutes);
  await app.register(mcpConnectionRoutes);
  await app.register(mcpProposalRoutes);
  await app.register(githubWebhookRoutes);
}

const followups = createFollowupWorker(app.log);
await app.register(healthRoutes);
await app.register(appRoutes);
if (!config.demo) {
  await app.register(ledgerAccessRoutes);
  await app.register(workspaceActivityRoutes);
  await app.register(approvalRoutes);
  await app.register(modelSelectionRoutes);
  await app.register(personalModelRoutes);
}
if (!config.standalone || config.personalModels || config.modelHistory.present) {
  await app.register(conversationRoutes);
  if (!config.standalone || config.personalModels) await app.register(chatRoutes);
  await app.register(pendingActionRoutes, { wakeFollowups: followups.wake });
}
if (!config.standalone) {
  await app.register(accountRoutes);
}

function startStandaloneMaintenance() {
  let sweeping = false;
  const timer = setInterval(async () => {
    if (sweeping) return;
    sweeping = true;
    try { await sweepStandaloneProposals(); }
    catch { logOperationalEvent(app.log, "warn", "standalone.proposals.cleanup_failed", {}); }
    finally { sweeping = false; }
  }, 30_000);
  timer.unref();
  return () => { clearInterval(timer); pendingBodies.clear(); };
}

const stopMcpMaintenance = config.standalone ? startStandaloneMaintenance() : config.mcpEnabled && config.mcpProposalKey
  ? startMcpProposalMaintenance(createMcpProposalLifecycleService())
  : () => undefined;
const pruneActivity = async () => {
  try {
    if (!config.demo) await pruneExpiredWorkspaceActivity();
  } catch {
    logOperationalEvent(app.log, "warn", "workspace.activity.prune_failed", {});
  }
};
void pruneActivity();
const activityMaintenance = setInterval(() => { void pruneActivity(); }, 60 * 60 * 1000);
activityMaintenance.unref();

// Graceful shutdown
const relay = config.personalModels ? createRelay() : null;
const shutdown = async () => {
  app.log.info("Shutting down...");
  stopMcpMaintenance();
  await followups.stop();
  clearInterval(activityMaintenance);
  await relay?.close();
  await closePool();
  await app.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// Start
try {
  await relay?.listen({ port: 9011, host: process.env.BEANPILOT_MODEL_RELAY_HOST || "127.0.0.1" });
  await app.listen({ port: config.port, host: config.host });
  followups.start();
  app.log.info(`SaaS backend listening at http://${config.host}:${config.port}`);
} catch (err) {
  logOperationalEvent(app.log, "error", "srv.start.failed", safeError(err));
  process.exit(1);
}
