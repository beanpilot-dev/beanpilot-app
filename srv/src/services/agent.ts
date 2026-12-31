import type { ChatSelection } from "./model-policy.js";
import { issueGrant } from "./personal-relay.js";
import { FastifyBaseLogger } from "fastify";
import { invalidateExecutionToken } from "./github.js";
import { config } from "../config.js";
import { logOperationalEvent, safeError } from "../lib/logging.js";

// ── Payload types ──────────────────────────────────────────────────────

export interface RepoInfo {
  url: string;
  token: string;
  branch?: string;
  github_repository_id?: string;
}

export interface LedgerPayload {
  management_id?: string | null;
  entry_path: string;
  sidecar_main_path: string;
  sidecar_write_dir: string;
  validated_head_sha?: string | null;
}

export interface ChatConversationMeta {
  workflow_id?: string | null;
  id?: string | null;
  tag?: string | null;
  account_whitelist?: string[] | null;
}

export interface ChatRequest {
  // Internal negotiation. Never serialize this flag in the strict chat body.
  toolDetailVersion?: 1;
  as_of?: string;
  guide_context?: { head_sha: string; branch: string; digest?: string };
  selection?: ChatSelection;
  repo: RepoInfo;
  user_id: string;
  request_id?: string | null;
  agent_run_id?: string | null;
  api_key: string;
  model?: string;
  query: string | null;
  resume_after_publication?: { commit_sha: string };
  conversation: ChatConversationMeta;
  messages: object[];
  ledger: LedgerPayload;
  uploaded_files?: Array<{ filename: string; content_base64: string }>;
}

export interface ApplyPendingActionRequest {
  repo: RepoInfo;
  user_id: string;
  request_id?: string | null;
  workflow_id: string;
  pending_action_id: string;
  payload_digest: string;
  integrity_digest: string;
  opaque_payload: Record<string, unknown>;
  approval_proof?: Record<string, unknown>;
  ledger: LedgerPayload;
}

export interface ApplyPendingActionResponse {
  publication_outcome?: "not_published";
  status?: "ok" | "error" | "APPLIED" | "SUCCESS" | string;
  result?: Record<string, unknown>;
  receipt?: Record<string, unknown>;
  error?: {
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
  };
}

export interface StatsRequest {
  repo: RepoInfo;
  user_id: string;
  request_id?: string | null;
  conversation: { tag: string };
  ledger: LedgerPayload;
}

export interface AccountsRequest {
  repo: RepoInfo;
  user_id: string;
  request_id?: string | null;
  ledger: LedgerPayload;
}

export interface CacheWarmupRequest {
  repo: RepoInfo;
  user_id: string;
  request_id?: string | null;
  ledger: LedgerPayload;
}

export interface CacheWarmupResponse {
  status?: "ok" | "error";
  cache_state?: "ready" | "busy" | "unavailable" | string;
  preflight_status?: "ok" | "setup_required" | "not_run" | string;
  request_id?: string | null;
  usage?: { duration_ms?: number };
  error?: {
    code?: string;
    message?: string;
  };
}

export interface ConversationTitleRequest {
  selection?: ChatSelection;
  user_id: string;
  request_id?: string | null;
  api_key: string;
  model?: string;
  query: string;
}

export interface ConversationTitleResponse {
  status?: "ok" | "error";
  title?: string;
  error?: {
    code?: string;
    message?: string;
  };
}

export interface OnboardingDiscoveryRequest {
  repo: RepoInfo;
  user_id: string;
  request_id?: string | null;
  entry_path?: string | null;
  expected_head_sha?: string | null;
}

export interface OnboardingSetupRequest {
  approved_digest?: string;
  repo: RepoInfo;
  user_id: string;
  request_id?: string | null;
  operation: "initialize_ledger" | "install_sidecar";
  entry_path?: string | null;
  sidecar_main_path?: string | null;
  sidecar_write_dir?: string | null;
  ledger_title?: string | null;
  operating_currency?: string | null;
  expected_head_sha?: string | null;
}

export interface AgentChunk {
  after_publication?: unknown;
  change?: unknown;
  draft_version?: number;
  is_task_complete?: boolean;
  require_user_input?: boolean;
  content?: string;
  type?: string;
  event_id?: string;
  run_id?: string;
  sequence?: number;
  category?: string;
  state?: string;
  phase?: string;
  actor?: string;
  task_id?: string;
  visibility?: string;
  display_key?: string;
  display_args?: Record<string, unknown>;
  fallback_text?: string;
  safe_detail_summary?: string;
  messages?: object[];
  trace_id?: string;
  trace_url?: string;
  usage?: { tokens: number | null; duration_ms: number };
  code?: string;
  status?: string;
  label?: string;
  title?: string;
  detail?: string;
  ledger_mutation_state?: string;
  outcome_summary?: string;
  summary?: string;
  requires_user_action?: boolean;
  pending_action?: Record<string, unknown>;
  pending_action_id?: string;
  workflow_id?: string;
  action_type?: string;
  schema_version?: string;
  opaque_payload?: Record<string, unknown>;
  payload?: Record<string, unknown>;
  display_summary?: Record<string, unknown>;
  payload_digest?: string;
  integrity_digest?: string;
  base_head_sha?: string;
  expires_at?: string;
  idempotency_key?: string;
}

export interface DispatchLogContext {
  logger?: FastifyBaseLogger;
  requestId?: string | null;
  userId?: string;
  conversationId?: string | null;
}

// ── SSE stream parser utility ──────────────────────────────────────────

export async function* streamSSE(
  url: string,
  body: unknown,
  logContext: DispatchLogContext = {},
  signal?: AbortSignal,
  toolDetailVersion?: 1,
): AsyncGenerator<AgentChunk> {
  logDispatch(logContext, "debug", "agent.dispatch.start", {
    endpoint: endpointName(url),
    response_type: "sse",
  });
  const toolDetails = toolDetailVersion === 1 && !config.demo && Boolean(config.ledgerRuntimeSecret)
    && (url === config.agentCoreUrl + "/agent/v1/chat" || url === config.agentCoreUrl + "/agent/v1/builtin/chat");
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    signal,
    headers: {
      ...(url.startsWith(config.agentCoreUrl + "/agent/v1/") && { "X-Agent-Core-Secret": config.ledgerRuntimeSecret }),
      ...(toolDetails && { "X-Beanpilot-Tool-Detail": "1" }),
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      ...requestIdHeader(logContext),
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    await response.text().catch(() => "");
    logDispatch(logContext, "error", "agent.dispatch.http_failed", {
      endpoint: endpointName(url),
      status_code: response.status,
    });
    throw new Error(`Agent-core returned HTTP ${response.status}`);
  }

  if (!response.body) {
    logDispatch(logContext, "error", "agent.dispatch.empty_body", {
      endpoint: endpointName(url),
    });
    throw new Error("Agent-core response has no body");
  }
  logDispatch(logContext, "info", "agent.dispatch.connected", {
    endpoint: endpointName(url),
    status_code: response.status,
  });

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) throw new Error("Agent stream ended without a terminator");

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;

        const data = trimmed.slice(5).trim();
        if (data === "[DONE]") {
          return;
        }

        let chunk: AgentChunk;
        try {
          chunk = JSON.parse(data) as AgentChunk;
        } catch {
          throw new Error("Malformed agent event");
        }
        if (!chunk || typeof chunk !== "object" || Array.isArray(chunk)) {
          throw new Error("Malformed agent event");
        }
        if (chunk.type === "tool_detail") {
          if (toolDetails) yield chunk;
          continue;
        }
        if (chunk.code === "REPO_AUTH_FAILED") invalidateBodyToken(body);
        if (chunk.type === "fatal") {
          logDispatch(logContext, fatalLogLevel(chunk.code), "agent.dispatch.fatal_chunk", {
            endpoint: endpointName(url),
            code: chunk.code ?? "UNKNOWN",
          });
        } else if (chunk.type === "error") {
          logDispatch(logContext, "warn", "agent.dispatch.error_chunk", {
            endpoint: endpointName(url),
            code: chunk.code ?? "UNKNOWN",
          });
        } else if (chunk.type === "activity") {
          logDispatch(logContext, "debug", "agent.dispatch.activity_chunk", {
            endpoint: endpointName(url),
            category: normalizeActivityToken(chunk.category),
            state: normalizeActivityToken(chunk.state),
            visibility: normalizeActivityToken(chunk.visibility),
          });
        }
        yield chunk;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// ── JSON response helper ───────────────────────────────────────────────

async function postJSON<T = unknown>(
  url: string,
  body: unknown,
  logContext: DispatchLogContext = {},
): Promise<{ ok: boolean; data?: T; error?: string; status: number }> {
  logDispatch(logContext, "debug", "agent.dispatch.start", {
    endpoint: endpointName(url),
    response_type: "json",
  });
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: {
      ...(url.startsWith(config.agentCoreUrl + "/agent/v1/") && { "X-Agent-Core-Secret": config.ledgerRuntimeSecret }),
      "Content-Type": "application/json",
      Accept: "application/json",
      ...requestIdHeader(logContext),
    },
    body: JSON.stringify(body),
  });

  const text = await response.text().catch(() => "");
  try {
    const data = JSON.parse(text) as T;
    if ((data as { error?: { code?: string } })?.error?.code === "REPO_AUTH_FAILED") invalidateBodyToken(body);
    logDispatch(logContext, response.ok ? "info" : "error", response.ok ? "agent.dispatch.succeeded" : "agent.dispatch.http_failed", {
      endpoint: endpointName(url),
      status_code: response.status,
    });
    return { ok: response.ok, data, status: response.status };
  } catch {
    logDispatch(logContext, response.ok ? "warn" : "error", "agent.dispatch.unparseable_json", {
      endpoint: endpointName(url),
      status_code: response.status,
    });
    return {
      ok: response.ok,
      error: `Agent-core returned HTTP ${response.status}`,
      status: response.status,
    };
  }
}

// ── Dispatchers ────────────────────────────────────────────────────────

/**
 * dispatchChat: POST to agent-core /agent/chat → SSE streaming proxy.
 */
export function dispatchChat(
  req: ChatRequest,
  logContext: DispatchLogContext = {},
  signal?: AbortSignal,
): AsyncGenerator<AgentChunk> {
  try {
    const { selection, toolDetailVersion, ...body } = req;
    if (req.resume_after_publication && !selection) throw new Error("Missing original recipient");
    if (selection?.source === "personal") return dispatchPersonalChat(body, selection, logContext, signal, toolDetailVersion);
    if (config.standalone) throw new Error("Personal model required");
    if (selection) return streamSSE(config.agentCoreUrl + "/agent/v1/builtin/chat",
      { ...body, model: selection.model, builtin_domain: selection.domain }, logContext, signal, toolDetailVersion);
    return streamSSE(`${config.agentCoreUrl}/agent/chat`, body, logContext, signal);
  } catch (error) {
    logDispatch(logContext, "error", "agent.dispatch.failed", safeError(error));
    throw error;
  }
}

/**
 * dispatchStats: POST to agent-core /agent/stats → JSON response.
 */
export async function dispatchStats(
  req: StatsRequest,
  logContext: DispatchLogContext = {},
) {
  try {
    return await postJSON(`${config.agentCoreUrl}/agent/stats`, req, logContext);
  } catch (error) {
    logDispatch(logContext, "error", "agent.dispatch.failed", safeError(error));
    throw error;
  }
}

/**
 * dispatchAccounts: POST to agent-core /agent/accounts → JSON response.
 */
export async function dispatchAccounts(
  req: AccountsRequest,
  logContext: DispatchLogContext = {},
) {
  try {
    return await postJSON(`${config.agentCoreUrl}/agent/accounts`, req, logContext);
  } catch (error) {
    logDispatch(logContext, "error", "agent.dispatch.failed", safeError(error));
    throw error;
  }
}

/**
 * dispatchCacheWarmup: POST to agent-core /agent/cache/warm → JSON response.
 */
export async function dispatchCacheWarmup(
  req: CacheWarmupRequest,
  logContext: DispatchLogContext = {},
) {
  try {
    return await postJSON<CacheWarmupResponse>(
      `${config.agentCoreUrl}/agent/cache/warm`,
      req,
      logContext,
    );
  } catch (error) {
    logDispatch(logContext, "error", "agent.dispatch.failed", safeError(error));
    throw error;
  }
}

/**
 * dispatchConversationTitle: POST to agent-core /agent/conversation-title.
 */
async function* dispatchPersonalChat(
  req: ChatRequest, selection: ChatSelection, context: DispatchLogContext, signal?: AbortSignal,
  toolDetailVersion?: 1,
) {
  const { api_key: _unused, repo, ledger, uploaded_files, ...payload } = req;
  const auth = await issueGrant({ ...selection, version: selection.credential_version,
    conversationId: context.conversationId!, requestId: context.requestId!, purpose: "chat" });
  try {
    yield* streamSSE(config.agentCoreUrl + "/agent/v1/chat", {
      ...payload, grant: auth.grant, provider: auth.profile,
      ...(selection.binding ? { binding: selection.binding, management_id: ledger.management_id ?? null } : { repo, ledger, uploaded_files }),
    }, context, signal, toolDetailVersion);
  } finally { auth.release(); }
}

export async function dispatchConversationTitle(
  req: ConversationTitleRequest,
  logContext: DispatchLogContext = {},
) {
  try {
    const { selection, ...body } = req;
    if (selection?.source === "personal") {
      const auth = await issueGrant({ ...selection, version: selection.credential_version,
        conversationId: logContext.conversationId!, requestId: logContext.requestId!, purpose: "title" });
      try {
        return await postJSON<ConversationTitleResponse>(config.agentCoreUrl + "/agent/v1/conversation-title", {
          user_id: req.user_id, request_id: req.request_id, query: req.query, model: selection.model,
          provider: auth.profile, grant: auth.grant,
          ...(selection.binding ? { binding: selection.binding } : {}),
        }, logContext);
      } finally { auth.release(); }
    }
    if (config.standalone) throw new Error("Personal model required");
    if (selection) return await postJSON<ConversationTitleResponse>(
      config.agentCoreUrl + "/agent/v1/builtin/conversation-title",
      { ...body, model: selection.model, builtin_domain: selection.domain }, logContext);
    return await postJSON<ConversationTitleResponse>(
      `${config.agentCoreUrl}/agent/conversation-title`,
      body,
      logContext,
    );
  } catch (error) {
    logDispatch(logContext, "error", "agent.dispatch.failed", safeError(error));
    throw error;
  }
}

/**
 * dispatchApplyPendingAction: POST to agent-core deterministic action apply.
 */
export async function dispatchApplyPendingAction(
  req: ApplyPendingActionRequest,
  logContext: DispatchLogContext = {},
) {
  try {
    return await postJSON<ApplyPendingActionResponse>(
      `${config.agentCoreUrl}/agent/actions/apply`,
      req,
      logContext,
    );
  } catch (error) {
    logDispatch(logContext, "error", "agent.dispatch.failed", safeError(error));
    throw error;
  }
}

export async function dispatchCheckPendingActionBatch(
  req: { pending_actions: Record<string, unknown>[]; ledger: LedgerPayload },
  logContext: DispatchLogContext = {},
) {
  return postJSON<ApplyPendingActionResponse>(
    `${config.agentCoreUrl}/agent/actions/check-batch`, req, logContext,
  );
}

export async function dispatchOnboardingDiscovery(
  req: OnboardingDiscoveryRequest,
  logContext: DispatchLogContext = {},
) {
  try {
    return await postJSON(`${config.agentCoreUrl}/agent/onboarding/discover`, req, logContext);
  } catch (error) {
    logDispatch(logContext, "error", "agent.dispatch.failed", safeError(error));
    throw error;
  }
}

export async function dispatchOnboardingSetupPreview(
  req: OnboardingSetupRequest,
  logContext: DispatchLogContext = {},
) {
  try {
    return await postJSON(`${config.agentCoreUrl}/agent/onboarding/setup/preview`, req, logContext);
  } catch (error) {
    logDispatch(logContext, "error", "agent.dispatch.failed", safeError(error));
    throw error;
  }
}

export async function dispatchOnboardingSetupConfirm(
  req: OnboardingSetupRequest,
  logContext: DispatchLogContext = {},
) {
  try {
    return await postJSON(`${config.agentCoreUrl}/agent/onboarding/setup/confirm`, req, logContext);
  } catch (error) {
    logDispatch(logContext, "error", "agent.dispatch.failed", safeError(error));
    throw error;
  }
}

function endpointName(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "agent-core";
  }
}

function fatalLogLevel(code: string | undefined): "warn" | "error" {
  return ["SETUP_REQUIRED", "REPO_AUTH_FAILED", "REPO_UNREACHABLE"].includes(code ?? "")
    ? "warn"
    : "error";
}

function normalizeActivityToken(value: unknown): string {
  if (typeof value !== "string" || !value) return "unknown";
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "_")
    .replace(/^[-_.]+|[-_.]+$/g, "")
    .slice(0, 80) || "unknown";
}

function logDispatch(
  context: DispatchLogContext,
  level: "debug" | "info" | "warn" | "error",
  event: string,
  fields: Record<string, unknown>,
): void {
  if (!context.logger) return;
  logOperationalEvent(context.logger, level, event, {
    request_id: context.requestId,
    user_id: context.userId,
    conversation_id: context.conversationId,
    ...fields,
  });
}

function requestIdHeader(context: DispatchLogContext): Record<string, string> {
  return context.requestId ? { "X-Request-Id": context.requestId } : {};
}

function invalidateBodyToken(body: unknown): void {
  const token = (body as { repo?: RepoInfo } | null)?.repo?.token;
  if (typeof token === "string") invalidateExecutionToken(token);
}
