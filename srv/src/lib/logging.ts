import { randomUUID } from "node:crypto";
import { FastifyBaseLogger, FastifyReply, FastifyRequest } from "fastify";

const REQUEST_ID_HEADER = "x-request-id";
const SAFE_DIAGNOSTIC_KEYS = new Set([
  "status_code",
  "has_code",
  "error_code",
  "setup_action",
]);
const SENSITIVE_KEY_PARTS = [
  "authorization",
  "cookie",
  "token",
  "secret",
  "privatekey",
  "private_key",
  "apikey",
  "api_key",
  "jwt",
  "code",
  "state",
  "password",
];

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface SafeError extends Record<string, unknown> {
  error_type: string;
  reason: string;
}

declare module "fastify" {
  interface FastifyRequest {
    operationalRequestId?: string;
  }
}

export function getOrCreateRequestId(
  request: FastifyRequest,
  reply?: FastifyReply,
): string {
  if (request.operationalRequestId) {
    if (reply) {
      reply.header("X-Request-Id", request.operationalRequestId);
    }
    return request.operationalRequestId;
  }
  const incoming = request.headers[REQUEST_ID_HEADER];
  const value = Array.isArray(incoming) ? incoming[0] : incoming;
  const requestId = isSafeIdentifier(value) ? value : randomUUID();
  request.operationalRequestId = requestId;
  if (reply) {
    reply.header("X-Request-Id", requestId);
  }
  return requestId;
}

export function requestLogContext(request: FastifyRequest, requestId: string) {
  return {
    request_id: requestId,
    method: request.method,
    path: request.url.split("?")[0],
  };
}

export function logOperationalEvent(
  logger: FastifyBaseLogger,
  level: LogLevel,
  event: string,
  fields: Record<string, unknown> = {},
): void {
  const payload = redactForLog({ event, ...fields });
  if (level === "debug") {
    logger.debug(payload, event);
  } else if (level === "info") {
    logger.info(payload, event);
  } else if (level === "warn") {
    logger.warn(payload, event);
  } else {
    logger.error(payload, event);
  }
}

export function safeError(error: unknown): SafeError {
  if (!(error instanceof Error)) {
    return { error_type: "UnknownError", reason: "unknown_error" };
  }
  return {
    error_type: error.name || "Error",
    reason: toReasonCode(error.message),
  };
}

export function toReasonCode(value: string | undefined | null): string {
  const reason = scrubReasonSource(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_ -]/g, "")
    .trim()
    .replace(/\s+/g, "_")
    .slice(0, 80);
  return reason || "operation_failed";
}

export function redactForLog(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactForLog(item));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  if ((value as { type?: unknown }).type === "tool_detail") return "[REDACTED_FINANCIAL_CONTENT]";

  const redacted: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (isSensitiveKey(key, raw)) {
      redacted[key] = "[REDACTED]";
    } else if (isFinancialContentKey(key)) {
      redacted[key] = "[REDACTED_FINANCIAL_CONTENT]";
    } else {
      redacted[key] = redactForLog(raw);
    }
  }
  return redacted;
}

function isSafeIdentifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{8,128}$/.test(value);
}

function isSensitiveKey(key: string, value: unknown): boolean {
  const normalized = key.toLowerCase().replace(/[-\s]/g, "_");
  if (["key", "proof", "grant", "envelope", "credential"].includes(normalized)) return true;
  if (SAFE_DIAGNOSTIC_KEYS.has(normalized)) {
    return false;
  }
  if (normalized === "code" && isSafeDiagnosticCode(value)) {
    return false;
  }
  return SENSITIVE_KEY_PARTS.some((part) => normalized.includes(part));
}

function isSafeDiagnosticCode(value: unknown): boolean {
  return typeof value === "string" && /^[A-Z0-9_]{2,80}$/.test(value);
}

function isFinancialContentKey(key: string): boolean {
  const normalized = key.toLowerCase();
  return [
    "message",
    "query",
    "messages",
    "content",
    "account",
    "accounts",
    "account_whitelist",
    "ledger",
    "transaction",
    "transactions",
    "amount",
    "balance",
    "rows",
    "raw_accounts",
    "tool_detail",
    "tool_details",
    "repo_url",
    "url",
  ].includes(normalized);
}

function scrubReasonSource(value: string): string {
  return value
    .replace(/\b(?:gh[opsur]_|sk-)[A-Za-z0-9_-]{8,}\b/g, "redacted")
    .replace(/\b[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "redacted")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "redacted");
}
