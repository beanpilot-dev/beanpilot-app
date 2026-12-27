import { and, desc, eq, gte, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { getDb } from "./drizzle.js";
import { usageEvents } from "./schema.js";

export interface UsageEventRecord {
  id: string;
  user_id: string;
  workspace_id: string | null;
  conversation_id: string | null;
  agent_run_id: string | null;
  request_id: string | null;
  event_type: string;
  quantity: number | null;
  unit: string;
  model: string | null;
  status: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface UsageEventInput {
  userId: string;
  workspaceId?: string | null;
  conversationId?: string | null;
  agentRunId?: string | null;
  requestId?: string | null;
  eventType: string;
  quantity?: number | null;
  unit: string;
  model?: string | null;
  status: string;
  metadata?: Record<string, unknown>;
}

export interface ChatUsageSummary {
  tokens?: unknown;
  duration_ms?: unknown;
}

const SAFE_METADATA_KEYS = new Set([
  "source",
  "reason",
  "endpoint",
  "agent_status",
  "cache_state",
  "preflight_status",
  "error_code",
  "status_code",
  "run_status",
  "phase",
  "has_usage",
  "token_usage_known",
  "duration_known",
  "action",
  "operation",
  "discovery_status",
  "setup_status",
  "validation_status",
]);

export async function recordUsageEvent(input: UsageEventInput): Promise<UsageEventRecord> {
  const quantity = safeQuantity(input.quantity);
  const rows = await getDb()
    .insert(usageEvents)
    .values({
      id: uuid().replace(/-/g, ""),
      userId: input.userId,
      workspaceId: input.workspaceId ?? null,
      conversationId: input.conversationId ?? null,
      agentRunId: input.agentRunId ?? null,
      requestId: input.requestId ?? null,
      eventType: safeToken(input.eventType, "unknown"),
      quantity,
      unit: safeToken(input.unit, "unknown"),
      model: input.model ? safeToken(input.model, "unknown") : null,
      status: safeToken(input.status, "unknown"),
      metadata: sanitizeUsageMetadata(input.metadata),
    })
    .returning();
  return rowToUsageEvent(rows[0]);
}

export async function recordChatUsage(input: {
  userId: string;
  workspaceId: string;
  conversationId: string;
  agentRunId: string;
  requestId: string;
  model: string;
  status: string;
  usage: ChatUsageSummary | null;
}): Promise<void> {
  const tokenCount = typeof input.usage?.tokens === "number" && Number.isFinite(input.usage.tokens)
    ? Math.max(0, Math.trunc(input.usage.tokens))
    : null;
  const durationMs = typeof input.usage?.duration_ms === "number" && Number.isFinite(input.usage.duration_ms)
    ? Math.max(0, Math.trunc(input.usage.duration_ms))
    : null;

  await recordUsageEvent({
    userId: input.userId,
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    agentRunId: input.agentRunId,
    requestId: input.requestId,
    eventType: "chat.tokens",
    quantity: tokenCount,
    unit: tokenCount === null ? "unknown" : "token",
    model: input.model,
    status: input.status,
    metadata: {
      source: "history_snapshot",
      has_usage: Boolean(input.usage),
      token_usage_known: tokenCount !== null,
    },
  });

  if (durationMs !== null) {
    await recordUsageEvent({
      userId: input.userId,
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      agentRunId: input.agentRunId,
      requestId: input.requestId,
      eventType: "chat.duration",
      quantity: durationMs,
      unit: "ms",
      model: input.model,
      status: input.status,
      metadata: {
        source: "history_snapshot",
        duration_known: true,
      },
    });
  }
}

export async function recordRequestUsage(input: {
  userId: string;
  workspaceId?: string | null;
  conversationId?: string | null;
  agentRunId?: string | null;
  requestId?: string | null;
  eventType: string;
  model?: string | null;
  status: string;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  await recordUsageEvent({
    userId: input.userId,
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    agentRunId: input.agentRunId,
    requestId: input.requestId,
    eventType: input.eventType,
    quantity: 1,
    unit: "request",
    model: input.model ?? null,
    status: input.status,
    metadata: input.metadata,
  });
}

export async function listRecentUsageEvents(input: {
  userId?: string;
  workspaceId?: string;
  limit?: number;
} = {}): Promise<UsageEventRecord[]> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const filters = [
    input.userId ? eq(usageEvents.userId, input.userId) : undefined,
    input.workspaceId ? eq(usageEvents.workspaceId, input.workspaceId) : undefined,
  ].filter(Boolean);
  const rows = await getDb()
    .select()
    .from(usageEvents)
    .where(filters.length ? and(...filters) : undefined)
    .orderBy(desc(usageEvents.createdAt))
    .limit(limit);
  return rows.map(rowToUsageEvent);
}

export async function listDailyUsageAggregates(input: {
  userId?: string;
  days?: number;
} = {}): Promise<Array<{ day: string; event_type: string; unit: string; quantity: number; event_count: number }>> {
  const since = new Date(Date.now() - Math.min(Math.max(input.days ?? 14, 1), 90) * 24 * 60 * 60 * 1000);
  const filters = [
    gte(usageEvents.createdAt, since),
    input.userId ? eq(usageEvents.userId, input.userId) : undefined,
  ].filter(Boolean);
  const rows = await getDb()
    .select({
      day: sql<string>`to_char(date_trunc('day', ${usageEvents.createdAt}), 'YYYY-MM-DD')`,
      event_type: usageEvents.eventType,
      unit: usageEvents.unit,
      quantity: sql<number>`COALESCE(SUM(${usageEvents.quantity}), 0)::int`,
      event_count: sql<number>`COUNT(*)::int`,
    })
    .from(usageEvents)
    .where(and(...filters))
    .groupBy(sql`date_trunc('day', ${usageEvents.createdAt})`, usageEvents.eventType, usageEvents.unit)
    .orderBy(sql`date_trunc('day', ${usageEvents.createdAt}) DESC`);
  return rows.map((row) => ({
    day: row.day,
    event_type: row.event_type,
    unit: row.unit,
    quantity: Number(row.quantity ?? 0),
    event_count: Number(row.event_count ?? 0),
  }));
}

export async function listUsageTotalsByUser(): Promise<Array<{
  user_id: string;
  tokens: number;
  duration_ms: number;
  unknown_token_events: number;
  event_count: number;
}>> {
  const rows = await getDb()
    .select({
      user_id: usageEvents.userId,
      tokens: sql<number>`COALESCE(SUM(CASE WHEN ${usageEvents.unit} = 'token' THEN ${usageEvents.quantity} ELSE 0 END), 0)::int`,
      duration_ms: sql<number>`COALESCE(SUM(CASE WHEN ${usageEvents.unit} = 'ms' THEN ${usageEvents.quantity} ELSE 0 END), 0)::int`,
      unknown_token_events: sql<number>`COUNT(*) FILTER (WHERE ${usageEvents.eventType} = 'chat.tokens' AND ${usageEvents.unit} = 'unknown')::int`,
      event_count: sql<number>`COUNT(*)::int`,
    })
    .from(usageEvents)
    .groupBy(usageEvents.userId);
  return rows.map((row) => ({
    user_id: row.user_id,
    tokens: Number(row.tokens ?? 0),
    duration_ms: Number(row.duration_ms ?? 0),
    unknown_token_events: Number(row.unknown_token_events ?? 0),
    event_count: Number(row.event_count ?? 0),
  }));
}

export function sanitizeUsageMetadata(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const safe: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(0, 30)) {
    const safeKey = safeToken(key, "");
    if (!safeKey || !SAFE_METADATA_KEYS.has(safeKey)) continue;
    const safeValue = safeMetadataValue(item);
    if (safeValue !== undefined) safe[safeKey] = safeValue;
  }
  return safe;
}

function safeMetadataValue(value: unknown): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : undefined;
  if (typeof value === "string") return safeToken(value, "").slice(0, 120) || undefined;
  return undefined;
}

function safeQuantity(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.trunc(value));
}

function safeToken(value: unknown, fallback: string): string {
  if (typeof value !== "string" || !value) return fallback;
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, "_")
    .replace(/^[-_.:]+|[-_.:]+$/g, "")
    .slice(0, 120) || fallback;
}

function rowToUsageEvent(row: typeof usageEvents.$inferSelect): UsageEventRecord {
  return {
    id: row.id,
    user_id: row.userId,
    workspace_id: row.workspaceId,
    conversation_id: row.conversationId,
    agent_run_id: row.agentRunId,
    request_id: row.requestId,
    event_type: row.eventType,
    quantity: row.quantity,
    unit: row.unit,
    model: row.model,
    status: row.status,
    metadata: row.metadata ?? {},
    created_at: row.createdAt.toISOString(),
  };
}
