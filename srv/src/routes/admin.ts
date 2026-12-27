import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { config } from "../config.js";
import { getPool, latestMigrationCreatedAt } from "../db/pool.js";
import {
  listDailyUsageAggregates,
  listRecentUsageEvents,
  listUsageTotalsByUser,
} from "../db/usage-events.js";
import { requireAuth } from "../middleware/auth.js";
import {
  getOrCreateRequestId,
  logOperationalEvent,
  requestLogContext,
  safeError,
} from "../lib/logging.js";

export default async function adminRoutes(app: FastifyInstance) {
  const requireAdminAccess = [requireAuth, requireLocalAdmin];

  app.get("/admin/availability", { preHandler: requireAuth }, async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    const available = config.enableLocalAdminPanel && isLocalRequest(request);
    if (!available) {
      logOperationalEvent(app.log, "warn", "admin.availability.denied", {
        ...requestLogContext(request, requestId),
        user_id: request.user?.id,
        reason: config.enableLocalAdminPanel ? "non_local_request" : "flag_disabled",
      });
    }
    return { available };
  });

  app.get("/admin/users", { preHandler: requireAdminAccess }, async () => {
    const totals = new Map((await listUsageTotalsByUser()).map((row) => [row.user_id, row]));
    const rows = await getPool().query<{
      id: string;
      name: string;
      email: string;
      locale: string | null;
      created_at: Date;
      latest_session_at: Date | null;
      workspace_id: string | null;
      workspace_name: string | null;
      workspace_status: string | null;
      workspace_status_reason: string | null;
      activation_state: string;
      invite_requested_at: Date | null;
    }>(`
      SELECT
        u.id,
        u.name,
        u.email,
        u.locale,
        u."createdAt" AS created_at,
        MAX(s."createdAt") AS latest_session_at,
        w.id AS workspace_id,
        w.name AS workspace_name,
        w.integration_status AS workspace_status,
        w.integration_status_reason AS workspace_status_reason,
        CASE
          WHEN EXISTS (
            SELECT 1 FROM activation_tokens at
            WHERE LOWER(at.email) = LOWER(u.email) AND at.used_at IS NOT NULL
          ) THEN 'used'
          WHEN EXISTS (
            SELECT 1 FROM activation_tokens at
            WHERE LOWER(at.email) = LOWER(u.email) AND at.expires_at <= NOW()
          ) THEN 'expired'
          WHEN EXISTS (
            SELECT 1 FROM activation_tokens at
            WHERE LOWER(at.email) = LOWER(u.email)
          ) THEN 'pending'
          ELSE 'none'
        END AS activation_state,
        MAX(ir.created_at) AS invite_requested_at
      FROM "user" u
      LEFT JOIN "session" s ON s."userId" = u.id
      LEFT JOIN workspace_members wm ON wm.user_id = u.id AND wm.role = 'owner'
      LEFT JOIN workspaces w ON w.id = wm.workspace_id
      LEFT JOIN invite_requests ir ON LOWER(ir.email) = LOWER(u.email)
      GROUP BY u.id, w.id
      ORDER BY u."createdAt" DESC
      LIMIT 200
    `);
    return {
      users: rows.rows.map((row) => {
        const usage = totals.get(row.id);
        return {
          id: row.id,
          name: row.name,
          email: row.email,
          locale: row.locale,
          created_at: row.created_at?.toISOString?.() ?? row.created_at,
          latest_session_at: row.latest_session_at?.toISOString() ?? null,
          workspace: row.workspace_id
            ? {
              id: row.workspace_id,
              name: row.workspace_name,
              integration_status: row.workspace_status,
              integration_status_reason: row.workspace_status_reason,
            }
            : null,
          activation_state: row.activation_state,
          invite_requested_at: row.invite_requested_at?.toISOString() ?? null,
          usage: usage ?? {
            user_id: row.id,
            tokens: 0,
            duration_ms: 0,
            unknown_token_events: 0,
            event_count: 0,
          },
        };
      }),
    };
  });

  app.get<{ Params: { userId: string } }>(
    "/admin/users/:userId",
    { preHandler: requireAdminAccess },
    async (request, reply) => {
      const userId = safeId(request.params.userId);
      if (!userId) {
        reply.code(400);
        return { detail: "Invalid user id" };
      }
      const userRows = await getPool().query<{
        id: string;
        name: string;
        email: string;
        locale: string | null;
        created_at: Date;
        email_verified: boolean;
        workspace_id: string | null;
        workspace_name: string | null;
        workspace_status: string | null;
        workspace_status_reason: string | null;
        ledger_setup_status: string | null;
        ledger_validation_status: string | null;
        ledger_validation_error_code: string | null;
      }>(`
        SELECT
          u.id,
          u.name,
          u.email,
          u.locale,
          u."createdAt" AS created_at,
          u."emailVerified" AS email_verified,
          w.id AS workspace_id,
          w.name AS workspace_name,
          w.integration_status AS workspace_status,
          w.integration_status_reason AS workspace_status_reason,
          wlc.setup_status AS ledger_setup_status,
          wlc.validation_status AS ledger_validation_status,
          wlc.validation_error_code AS ledger_validation_error_code
        FROM "user" u
        LEFT JOIN workspace_members wm ON wm.user_id = u.id AND wm.role = 'owner'
        LEFT JOIN workspaces w ON w.id = wm.workspace_id
        LEFT JOIN workspace_ledger_configs wlc ON wlc.workspace_id = w.id
        WHERE u.id = $1
        LIMIT 1
      `, [userId]);
      if (!userRows.rows[0]) {
        reply.code(404);
        return { detail: "User not found" };
      }
      const [recent_usage, daily_usage, runs] = await Promise.all([
        listRecentUsageEvents({ userId, limit: 50 }),
        listDailyUsageAggregates({ userId, days: 14 }),
        recentRunsForUser(userId, 30),
      ]);
      const row = userRows.rows[0];
      return {
        user: {
          id: row.id,
          name: row.name,
          email: row.email,
          locale: row.locale,
          email_verified: row.email_verified,
          created_at: row.created_at?.toISOString?.() ?? row.created_at,
          workspace: row.workspace_id
            ? {
              id: row.workspace_id,
              name: row.workspace_name,
              integration_status: row.workspace_status,
              integration_status_reason: row.workspace_status_reason,
              ledger_setup_status: row.ledger_setup_status,
              ledger_validation_status: row.ledger_validation_status,
              ledger_validation_error_code: row.ledger_validation_error_code,
            }
            : null,
        },
        recent_usage,
        daily_usage,
        recent_runs: runs,
      };
    },
  );

  app.get("/admin/usage", { preHandler: requireAdminAccess }, async () => {
    const [totals_by_user, recent_events, daily] = await Promise.all([
      listUsageTotalsByUser(),
      listRecentUsageEvents({ limit: 100 }),
      listDailyUsageAggregates({ days: 14 }),
    ]);
    return { totals_by_user, recent_events, daily };
  });

  app.get(
    "/admin/runs",
    { preHandler: requireAdminAccess },
    async () => ({ runs: await recentRunsForUser(null, 100) }),
  );

  app.get(
    "/admin/failures",
    { preHandler: requireAdminAccess },
    async () => ({ failures: await recentFailedRuns(100) }),
  );

  app.get("/admin/health", { preHandler: requireAdminAccess }, async () => {
    const dbStarted = Date.now();
    await getPool().query("SELECT 1");
    const dbDurationMs = Date.now() - dbStarted;
    let agentCore: Record<string, unknown> = { status: "unavailable" };
    try {
      const response = await fetch(`${config.agentCoreUrl}/health`);
      const data = await response.json().catch(() => ({}));
      agentCore = {
        status: response.ok ? "ok" : "error",
        status_code: response.status,
        version: typeof data.version === "string" ? data.version : null,
      };
    } catch (error) {
      agentCore = { status: "error", ...safeError(error) };
    }
    return {
      database: { status: "ok", duration_ms: dbDurationMs },
      migrations: { latest_required_at: latestMigrationCreatedAt },
      feature_flags: {
        allow_open_registration: config.allowOpenRegistration,
        show_context_inspector: config.showContextInspector,
        enable_chat_attachments: config.enableChatAttachments,
        enable_local_admin_panel: config.enableLocalAdminPanel,
      },
      agent_core: agentCore,
    };
  });
}

async function requireLocalAdmin(request: FastifyRequest, reply: FastifyReply) {
  const requestId = getOrCreateRequestId(request, reply);
  if (!config.enableLocalAdminPanel) {
    reply.code(404).send({ detail: "Not found", request_id: requestId });
    return;
  }
  if (!isLocalRequest(request)) {
    logOperationalEvent(request.log, "warn", "admin.access.denied", {
      ...requestLogContext(request, requestId),
      user_id: request.user?.id,
      reason: "non_local_request",
    });
    reply.code(403).send({ detail: "Local admin access only", request_id: requestId });
  }
}

function isLocalRequest(request: FastifyRequest): boolean {
  return isLocalOrPrivateAddress(request.ip);
}

function isLocalOrPrivateAddress(value: string): boolean {
  const ip = value.startsWith("::ffff:") ? value.slice("::ffff:".length) : value;
  if (ip === "127.0.0.1" || ip === "::1" || ip === "localhost") return true;
  const parts = ip.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return ip.toLowerCase().startsWith("fe80:")
      || ip.toLowerCase().startsWith("fc")
      || ip.toLowerCase().startsWith("fd");
  }
  const [a, b] = parts;
  return a === 10
    || a === 127
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254);
}

async function recentRunsForUser(userId: string | null, limit: number) {
  const params: unknown[] = [Math.min(Math.max(limit, 1), 200)];
  const userFilter = userId ? "WHERE c.user_id = $2" : "";
  if (userId) params.push(userId);
  const rows = await getPool().query<{
    id: string;
    user_id: string;
    conversation_id: string;
    workspace_id: string | null;
    status: string;
    phase: string | null;
    request_id: string | null;
    failure_code: string | null;
    failure_message: string | null;
    started_at: Date | null;
    ended_at: Date | null;
    created_at: Date;
  }>(`
    SELECT
      ar.id,
      c.user_id,
      ar.conversation_id,
      c.workspace_id,
      ar.status,
      ar.phase,
      ar.request_id,
      ar.failure_code,
      ar.failure_message,
      ar.started_at,
      ar.ended_at,
      ar.created_at
    FROM agent_runs ar
    INNER JOIN conversations c ON c.id = ar.conversation_id
    ${userFilter}
    ORDER BY ar.created_at DESC
    LIMIT $1
  `, params);
  return rows.rows.map(formatRunRow);
}

async function recentFailedRuns(limit: number) {
  const rows = await getPool().query<{
    id: string;
    user_id: string;
    conversation_id: string;
    workspace_id: string | null;
    status: string;
    phase: string | null;
    request_id: string | null;
    failure_code: string | null;
    failure_message: string | null;
    started_at: Date | null;
    ended_at: Date | null;
    created_at: Date;
  }>(`
    SELECT
      ar.id,
      c.user_id,
      ar.conversation_id,
      c.workspace_id,
      ar.status,
      ar.phase,
      ar.request_id,
      ar.failure_code,
      ar.failure_message,
      ar.started_at,
      ar.ended_at,
      ar.created_at
    FROM agent_runs ar
    INNER JOIN conversations c ON c.id = ar.conversation_id
    WHERE ar.status = 'failed'
    ORDER BY ar.created_at DESC
    LIMIT $1
  `, [Math.min(Math.max(limit, 1), 200)]);
  return rows.rows.map(formatRunRow);
}

function formatRunRow(row: {
  id: string;
  user_id: string;
  conversation_id: string;
  workspace_id: string | null;
  status: string;
  phase: string | null;
  request_id: string | null;
  failure_code: string | null;
  failure_message: string | null;
  started_at: Date | null;
  ended_at: Date | null;
  created_at: Date;
}) {
  return {
    id: row.id,
    user_id: row.user_id,
    conversation_id: row.conversation_id,
    workspace_id: row.workspace_id,
    status: row.status,
    phase: row.phase,
    request_id: row.request_id,
    failure_code: row.failure_code,
    failure_message: row.failure_message,
    started_at: row.started_at?.toISOString() ?? null,
    ended_at: row.ended_at?.toISOString() ?? null,
    created_at: row.created_at.toISOString(),
  };
}

function safeId(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? value : null;
}
