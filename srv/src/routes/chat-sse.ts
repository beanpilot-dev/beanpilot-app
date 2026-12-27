import {
  AgentActivityVisibility,
  AgentRunActivityInput,
  AgentRunActivityRecord,
  AgentRunRecord,
} from "../db/agent-runs.js";
import { AgentChunk } from "../services/agent.js";
import { PendingActionSummary } from "../db/workflows.js";

export const PROCESSING_STATE_LABELS = {
  starting: "Starting request",
  syncing_workspace: "Syncing your ledger",
  validating_ledger: "Checking ledger health",
  working: "Working on your request",
  waiting_for_review: "Preview ready",
  applying_changes: "Applying changes",
  completed: "Completed",
  failed: "Failed",
} as const;
export const LEDGER_MUTATION_STATE_BY_PROCESSING_STATE = {
  starting: "read_only",
  syncing_workspace: "read_only",
  validating_ledger: "read_only",
  working: "read_only",
  waiting_for_review: "waiting_for_review",
  applying_changes: "applying_changes",
  completed: "read_only",
  failed: "reverted_or_failed_safely",
} as const;
const SENSITIVE_ACTIVITY_TEXT_PATTERNS = [
  /\b(?:sk|ghs|ghp|github_pat|bearer|token|password|secret|api[_-]?key)[A-Za-z0-9_:/+=.-]*/i,
  /(?:^|\s)(?:\/[\w.-]+){2,}/,
  /(?:^|\s)(?:\.{0,2}\/)?(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]{1,8}/,
  /[A-Za-z]:\\/,
  /\b(?:git|bean-check|bean-query|python|curl|npm|docker)\s+[-\w./:=]+/i,
  /\b(?:Assets|Liabilities|Equity|Income|Expenses):[A-Za-z0-9:_-]+/,
  /\b\d+(?:\.\d+)?\s+[A-Z]{2,6}\b/,
  /\bTraceback\b|\bFile "/,
  /https?:\/\/|git@/,
];
const ALLOWED_NUMERIC_ACTIVITY_KEYS = new Set([
  "duration_ms",
  "task_count",
  "tool_count",
  "sequence",
  "count",
]);

export type ProcessingStateName = keyof typeof PROCESSING_STATE_LABELS;
export type LedgerMutationState =
  | "read_only"
  | "draft_created"
  | "waiting_for_review"
  | "applying_changes"
  | "committed"
  | "reverted_or_failed_safely";

export function normalizeAgentErrorChunk(chunk: { type?: string; code?: string }, requestId: string) {
  const code = safeAgentCode(chunk.code);
  return {
    type: chunk.type === "error" ? "error" : "fatal",
    code,
    message: safeAgentMessage(code),
    request_id: requestId,
    is_task_complete: true,
    require_user_input: false,
    content: `Error: ${safeAgentMessage(code)} Reference ${requestId}.`,
  };
}

export function normalizeActivityChunk(chunk: AgentChunk, runId: string): {
  record: AgentRunActivityInput;
  forward: AgentChunk | null;
} | null {
  if (chunk.type !== "activity") return null;
  if (
    typeof chunk.event_id !== "string"
    || typeof chunk.sequence !== "number"
    || !Number.isInteger(chunk.sequence)
    || chunk.sequence <= 0
    || typeof chunk.category !== "string"
    || typeof chunk.state !== "string"
  ) {
    return null;
  }

  const visibility = safeActivityVisibility(chunk.visibility);
  const record = {
    runId,
    eventId: safeActivityToken(chunk.event_id),
    sequence: chunk.sequence,
    category: safeActivityToken(chunk.category),
    state: safeActivityToken(chunk.state),
    phase: safeNullableActivityToken(chunk.phase),
    actor: safeNullableActivityToken(chunk.actor),
    taskIdentifier: safeNullableActivityToken(chunk.task_id),
    visibility,
    displayKey: safeNullableDisplayKey(chunk.display_key),
    displayArgs: safeDisplayArgs(chunk.display_args),
    safeDetailSummary: safeNullableText(chunk.safe_detail_summary),
  };

  const forward = visibility === "timeline" || visibility === "details"
    ? {
      type: "activity",
      event_id: record.eventId,
      run_id: runId,
      sequence: record.sequence,
      category: record.category,
      state: record.state,
      phase: record.phase ?? undefined,
      actor: record.actor ?? undefined,
      task_id: record.taskIdentifier ?? undefined,
      visibility,
      display_key: record.displayKey ?? undefined,
      display_args: record.displayArgs,
      fallback_text: safeNullableText(chunk.fallback_text) ?? undefined,
      safe_detail_summary: record.safeDetailSummary ?? undefined,
      is_task_complete: false,
      require_user_input: false,
      content: "",
    }
    : null;

  return { record, forward };
}

export function safeActivityVisibility(value: unknown): AgentActivityVisibility {
  return value === "timeline" || value === "details" ? value : "internal";
}

export function safeActivityToken(value: unknown): string {
  if (typeof value !== "string" || !value) return "unknown";
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "_")
    .replace(/^[-_.]+|[-_.]+$/g, "")
    .slice(0, 100) || "unknown";
}

export function safeNullableActivityToken(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  return safeActivityToken(value);
}

export function safeNullableDisplayKey(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const safe = value
    .replace(/[^A-Za-z0-9_.-]+/g, "_")
    .replace(/^[-_.]+|[-_.]+$/g, "")
    .slice(0, 120);
  return safe || null;
}

export function safeNullableText(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const safe = value.replace(/\s+/g, " ").trim().slice(0, 240);
  if (SENSITIVE_ACTIVITY_TEXT_PATTERNS.some((pattern) => pattern.test(safe))) {
    return null;
  }
  return safe || null;
}

export function safeDisplayArgs(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const safe: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(0, 20)) {
    const safeKey = safeActivityToken(key);
    if (containsSensitiveActivityKey(safeKey)) continue;
    const safeValue = safeDisplayValue(safeKey, item);
    if (safeValue !== undefined) safe[safeKey] = safeValue;
  }
  return safe;
}

export function safeDisplayValue(key: string, value: unknown): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    return ALLOWED_NUMERIC_ACTIVITY_KEYS.has(key) ? value : undefined;
  }
  if (typeof value === "string") return safeNullableText(value);
  if (Array.isArray(value)) {
    return value
      .slice(0, 10)
      .map((item) => safeDisplayValue(key, item))
      .filter((item) => item !== undefined);
  }
  if (typeof value === "object") return safeDisplayArgs(value);
  return undefined;
}

export function containsSensitiveActivityKey(key: string): boolean {
  return /token|secret|password|api|repo|url|path|command|stdout|stderr|prompt|ledger|account|amount|balance|total|value|usage/.test(key);
}

export function isLegacyAgentErrorChunk(chunk: AgentChunk): boolean {
  return !chunk.type
    && typeof chunk.content === "string"
    && /^Error:\s+/.test(chunk.content);
}

export function buildProcessingState(input: {
  runId: string;
  state: ProcessingStateName;
  label?: string | null;
  detail?: string | null;
  ledgerMutationState?: LedgerMutationState;
  outcomeSummary?: string | null;
  requiresUserAction?: boolean;
  requireUserInput?: boolean;
  isTaskComplete?: boolean;
}) {
  const requiresUserAction = input.requiresUserAction ?? input.state === "waiting_for_review";
  const requireUserInput = input.requireUserInput ?? input.state === "waiting_for_review";
  return {
    type: "processing_state",
    run_id: input.runId,
    state: input.state,
    label: safeNullableText(input.label) ?? PROCESSING_STATE_LABELS[input.state],
    detail: safeNullableText(input.detail) ?? undefined,
    ledger_mutation_state: input.ledgerMutationState ?? LEDGER_MUTATION_STATE_BY_PROCESSING_STATE[input.state],
    outcome_summary: safeNullableText(input.outcomeSummary) ?? undefined,
    requires_user_action: requiresUserAction,
    is_task_complete: input.isTaskComplete ?? (input.state === "completed" || input.state === "failed"),
    require_user_input: requireUserInput,
    content: "",
  };
}

export function normalizeProcessingStateChunk(chunk: AgentChunk, runId: string) {
  if (chunk.type !== "processing_state") return null;
  const state = safeProcessingState(chunk.state);
  if (!state) return null;
  const ledgerMutationState = safeLedgerMutationState(chunk.ledger_mutation_state)
    ?? LEDGER_MUTATION_STATE_BY_PROCESSING_STATE[state];
  return buildProcessingState({
    runId,
    state,
    label: chunk.label,
    detail: chunk.detail,
    ledgerMutationState,
    outcomeSummary: chunk.outcome_summary,
    requiresUserAction: typeof chunk.requires_user_action === "boolean"
      ? chunk.requires_user_action
      : undefined,
    requireUserInput: typeof chunk.require_user_input === "boolean"
      ? chunk.require_user_input
      : undefined,
    isTaskComplete: typeof chunk.is_task_complete === "boolean"
      ? chunk.is_task_complete
      : undefined,
  });
}

export function safeProcessingState(value: unknown): ProcessingStateName | null {
  return value === "starting"
    || value === "syncing_workspace"
    || value === "validating_ledger"
    || value === "working"
    || value === "waiting_for_review"
    || value === "applying_changes"
    || value === "completed"
    || value === "failed"
    ? value
    : null;
}

export function safeLedgerMutationState(value: unknown): LedgerMutationState | null {
  return value === "read_only"
    || value === "draft_created"
    || value === "waiting_for_review"
    || value === "applying_changes"
    || value === "committed"
    || value === "reverted_or_failed_safely"
    ? value
    : null;
}

export function deriveTerminalLedgerMutationState(input: {
  failed: boolean;
  hasPendingAction: boolean;
}): LedgerMutationState {
  if (input.failed) return "read_only";
  if (input.hasPendingAction) return "waiting_for_review";
  return "read_only";
}

export function extractPendingActionChunk(chunk: AgentChunk): {
  actionType: string;
  schemaVersion: string;
  idempotencyKey: string;
  opaquePayload: Record<string, unknown>;
  integrityDigest: string | null;
  displaySummary: Record<string, unknown>;
  baseHeadSha: string | null;
  expiresAt: Date;
} | null {
  if (!isApprovalRequiredChunk(chunk)) return null;
  const source: Record<string, unknown> = isPlainObject(chunk.pending_action)
    ? chunk.pending_action
    : chunk as Record<string, unknown>;
  const contract = isPlainObject(source.contract)
    ? source.contract
    : null;
  const opaquePayload = firstPlainObject(
    source.opaque_payload,
    source.payload,
    contract,
    isPlainObject(source.execution_spec) ? source : null,
  );
  if (!opaquePayload) return null;
  const actionType = safeProtocolToken(source.action_type) ?? "ledger_action";
  const schemaVersion = safeProtocolToken(source.schema_version) ?? String(source.schema_version ?? "v1");
  const idempotencyKey = safeIdempotencyKey(source.idempotency_key)
    ?? safeIdempotencyKey(source.pending_action_id)
    ?? `${actionType}:${schemaVersion}:${JSON.stringify(Object.keys(opaquePayload).sort())}`;
  const displaySummary = firstPlainObject(source.display_summary, source.summary, source.display) ?? {};
  return {
    actionType,
    schemaVersion,
    idempotencyKey,
    opaquePayload,
    integrityDigest: safeDigest(source.integrity_digest) ?? safeDigest(source.digest),
    displaySummary,
    baseHeadSha: safeSha(source.base_head_sha),
    expiresAt: safeExpiry(source.expires_at),
  };
}

export function isApprovalRequiredChunk(chunk: AgentChunk): boolean {
  return chunk.type === "approval_required"
    || chunk.type === "awaiting_approval"
    || chunk.type === "pending_action";
}

export function firstPlainObject(...values: unknown[]): Record<string, unknown> | null {
  for (const value of values) {
    if (isPlainObject(value)) return value;
  }
  return null;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function safeProtocolToken(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const safe = value.replace(/[^A-Za-z0-9_.:-]+/g, "_").slice(0, 100);
  return safe || null;
}

export function safeIdempotencyKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const safe = value.replace(/[^A-Za-z0-9_.:-]+/g, "_").slice(0, 180);
  return safe || null;
}

export function safeDigest(value: unknown): string | null {
  return typeof value === "string" && /^[A-Fa-f0-9]{32,128}$/.test(value) ? value : null;
}

export function safeSha(value: unknown): string | null {
  return typeof value === "string" && /^[A-Fa-f0-9]{7,64}$/.test(value) ? value : null;
}

export function safeExpiry(value: unknown): Date {
  if (typeof value === "string") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime()) && parsed.getTime() > Date.now()) return parsed;
  }
  return new Date(Date.now() + 30 * 60 * 1000);
}

export function summarizeRun(run: AgentRunRecord, activities: AgentRunActivityRecord[] = []) {
  return {
    id: run.id,
    conversation_id: run.conversation_id,
    workflow_id: run.workflow_id,
    triggering_message_id: run.triggering_message_id,
    triggering_action_id: run.triggering_action_id,
    final_assistant_message_id: run.final_assistant_message_id,
    status: run.status,
    phase: run.phase,
    client_request_id: run.client_request_id,
    request_id: run.request_id,
    context_manifest: run.context_manifest,
    failure_code: run.failure_code,
    failure_message: run.failure_message,
    failure_metadata: run.failure_metadata,
    started_at: run.started_at,
    ended_at: run.ended_at,
    created_at: run.created_at,
    updated_at: run.updated_at,
    activities: activities
      .filter((activity) => activity.visibility === "timeline" || activity.visibility === "details")
      .map(summarizeActivity),
  };
}

export function summarizeActivity(activity: AgentRunActivityRecord) {
  return {
    id: activity.id,
    run_id: activity.run_id,
    event_id: activity.event_id,
    sequence: activity.sequence,
    category: activity.category,
    state: activity.state,
    phase: activity.phase,
    actor: activity.actor,
    task_id: activity.task_identifier,
    visibility: activity.visibility,
    display_key: activity.display_key,
    display_args: activity.display_args,
    safe_detail_summary: activity.safe_detail_summary,
    created_at: activity.created_at,
    updated_at: activity.updated_at,
  };
}

export function safeAgentCode(code: string | undefined): string {
  return code && /^[A-Z0-9_]{2,80}$/.test(code) ? code : "AGENT_CORE_ERROR";
}

export function safeAgentMessage(code: string): string {
  if (code === "AGENT_USAGE_LIMIT") return "Request limit reached. Try a smaller task.";
  if (code === "MODEL_GUIDE_CONFLICT") return "Ledger memory changed. Refresh before sending again.";
  if (code === "MODEL_AUTH_FAILED") return "The model provider rejected the credential. Check Models & keys.";
  if (code === "MODEL_RATE_LIMITED") return "Check your provider quota or try again later.";
  if (code === "MODEL_UNAVAILABLE") return "The selected model is unavailable. Check Models & keys.";
  if (code === "MODEL_TIMEOUT") return "Model response timed out. Please retry.";
  if (code === "PREFLIGHT_FAILED") return "Ledger validation failed. Check the ledger before retrying.";
  if (code === "SETUP_REQUIRED") return "Ledger setup is required.";
  if (code === "REPO_AUTH_FAILED") return "Repository authorization failed.";
  if (code === "REPO_UNREACHABLE") return "Repository is unreachable.";
  return "Agent request failed.";
}
