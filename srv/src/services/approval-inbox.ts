import { config } from "../config.js";
import { getConversation, listConversations } from "../db/conversations.js";
import {
  chatReviewFor, demoPendingByConversation, pageFor, pendingByConversation, summaryFor,
  type ApprovalSource, type PageRequest, type ReviewRow,
} from "../db/approval-inbox.js";
import {
  digestObject, listPendingActionsForWorkflow, summarizePendingAction, type PendingActionRecord,
} from "../db/workflows.js";
import { readBody } from "../lib/standalone-chat-memory.js";
import { projectChatReview, reviewStats, type ChatReviewTarget } from "./approval-preview.js";
import { currentScope, stillCurrent, type Session, type Scope } from "./approval-scope.js";
import { chatPreview } from "./standalone-publication.js";

export function approvalSources(): ApprovalSource[] {
  const sources: ApprovalSource[] = [];
  if (config.demo) return sources;
  if (!config.standalone || config.personalModels || config.modelHistory.present) sources.push("chat");
  if (config.mcpEnabled) sources.push("mcp");
  return sources;
}

// A response must never be shown beneath a previous owner's ledger label.
// Include read and write generations so changing access on the same branch
// also retires a cached page. The client never supplies this as authority.
function publicScope(scope: Scope) {
  const revision = digestObject([scope.userId, scope.workspaceId, scope.hostedBindingId,
    scope.standaloneBindingId, scope.repositoryId, scope.branch, scope.revision, scope.managementId, scope.generation]);
  return { repository_id: scope.repositoryId, branch: scope.branch, revision };
}

export async function conversationsWithApprovals(userId: string, session?: Session) {
  const scope = config.demo ? null : await currentScope(userId, session);
  if (!scope && !config.demo) return [];
  const conversations = await listConversations(userId, scope ?? undefined);
  if (!conversations[0]?.workspace_id) return [];
  const counts = scope ? await pendingByConversation(scope)
    : await demoPendingByConversation(userId, conversations[0].workspace_id);
  // Both projections use one authorized binding. If it changed during the
  // read, returning only the old conversation titles would still leak data.
  const visible = scope ? await stillCurrent(scope, session) : (await getConversation(conversations[0].id))?.user_id === userId;
  return visible ? conversations.map(row => ({ ...row, pending_action_count: counts.get(row.id) ?? 0 })) : [];
}

async function collect<T>(
  session: Session, source: PageRequest["source"], load: (scope: Scope, source: ApprovalSource) => Promise<T>,
) {
  const scope = await currentScope(session.userId, session);
  if (!scope) return null;
  const sources = approvalSources().filter(enabled => source === "all" || source === enabled);
  if (!sources.length) return null;
  const results = await Promise.allSettled(sources.map(enabled => load(scope, enabled)));
  if (!await stillCurrent(scope, session)) return null;
  const unavailable_sources = sources.filter((_, index) => results[index].status === "rejected");
  if (unavailable_sources.length === sources.length) throw new Error("Approval metadata unavailable");
  return {
    scope: publicScope(scope), sources, unavailable_sources,
    values: results.flatMap(result => result.status === "fulfilled" ? [result.value] : []),
  };
}

export async function approvalSummary(session: Session) {
  const result = await collect(session, "all", summaryFor);
  if (!result) return null;
  const { sources, unavailable_sources, values } = result;
  const expiry = values.flatMap(row => row.expiry ? [row.expiry.toISOString()] : []).sort()[0];
  const chat = values.find(row => row.source === "chat" && row.enabled);
  return {
    scope: result.scope,
    chat_revision: chat ? `${chat.pending}:${chat.badge_version ?? "0"}` : null,
    sources: sources.filter(source => !values.some(row => row.source === source && !row.enabled)),
    unavailable_sources,
    pending_count: unavailable_sources.length ? null : values.reduce((n, row) => n + row.pending, 0),
    reconciliation_count: unavailable_sources.length ? null : values.reduce((n, row) => n + row.reconciliation, 0),
    next_expiry: expiry ?? null,
  };
}

function item(source: ApprovalSource, row: ReviewRow) {
  const [insert, replace, del] = row.counts ?? [];
  const title = config.standalone && row.conversation_id
    ? readBody("title:" + row.conversation_id)?.content : null;
  const visible = row.state !== "invalidated" && row.state !== "unverified";
  return {
    source, id: row.id, conversation_id: row.conversation_id,
    source_name: title?.slice(0, 180) ?? row.source_name, state: row.state,
    run_state: row.state === "active" || row.state === "preparing" || row.state === "published" ? row.run_state : null,
    kind: visible && ["transaction", "price", "guide_change"].includes(row.kind) ? row.kind : "change_set",
    counts: visible && row.counts?.length === 3 && row.counts.every(n => Number.isSafeInteger(n) && n >= 0)
      ? { insert, replace, delete: del } : null,
    created_at: row.created_at.toISOString(), updated_at: row.updated_at.toISOString(), expires_at: row.expires_at.toISOString(),
  };
}

export async function approvalPage(session: Session, request: PageRequest) {
  const result = await collect(session, request.source, async (scope, source) => ({
    source, ...await pageFor(scope, source, request),
  }));
  if (!result) return null;
  const { unavailable_sources, values } = result;
  const rows = values.flatMap(({ source, rows }) => rows.map(row => ({ source, row })))
    .sort((a, b) => a.row.rank - b.row.rank || (a.row.key < b.row.key ? -1 : 1));
  const last = rows[request.limit - 1]?.row;
  const next = last && rows.length > request.limit
    ? Buffer.from(JSON.stringify([request.section, request.source, last.rank, last.key])).toString("base64url") : null;
  return {
    scope: result.scope,
    items: rows.slice(0, request.limit).map(({ source, row }) => item(source, row)), unavailable_sources,
    total: unavailable_sources.length ? null : values.reduce((n, page) => n + page.total, 0),
    next_cursor: next,
  };
}

type ChatRow = NonNullable<Awaited<ReturnType<typeof chatReviewFor>>>;

function sameMembers(scope: Scope, row: ChatRow, actions: PendingActionRecord[]) {
  return actions.length > 0 && actions.length === Object.keys(row.digests).length
    && new Set(actions.map(action => action.id)).size === actions.length
    && actions.every(action => action.workspace_id === scope.workspaceId && action.workflow_id === row.id
      && action.conversation_id === row.conversation_id && action.payload_digest === row.digests[action.id]);
}

export function approvedDisplay(target: ChatReviewTarget, action: PendingActionRecord) {
  const payload = action.opaque_payload;
  if (action.state !== "active" || action.reconciliation_required_at || action.action_type !== "change_set"
    || !(Date.parse(action.expires_at) > Date.now()) || action.integrity_digest !== payload.digest
    || typeof payload.expires_at !== "string" || !(Date.parse(payload.expires_at) >= Date.parse(action.expires_at))) return null;
  const review = projectChatReview(payload, action.display_summary, action.base_head_sha, target);
  if (!review) return null;
  const digest = target.deployment
    ? chatPreview(payload, target.deployment, target.owner, target.managementId).digest : digestObject(payload);
  if (digest !== action.payload_digest) return null;
  return { kind: "change_set_preview", summary: review.title, diff: review.diff, review };
}

function displaysFor(scope: Scope, row: ChatRow, actions: PendingActionRecord[]) {
  if (!scope.managementId || (row.state !== "active" && row.state !== "unverified")
    || row.run_state === "processing") return null;
  // A pre-migration action can be authorized only from its own original
  // envelope. A single missing or damaged member disables the entire group.
  const displays = actions.map(action => approvedDisplay(scope.target, action));
  return displays.every(display => display !== null) ? displays : null;
}

// A decision needs one access check. Compute read and review permission
// against the same source, membership, lifecycle and grant snapshot.
export async function chatDecisionAccess(
  userId: string, workspaceId: string, workflowId: string, actions: PendingActionRecord[],
): Promise<"review" | "read" | null> {
  if (!approvalSources().includes("chat")) return null;
  const scope = await currentScope(userId);
  if (scope?.workspaceId !== workspaceId) return null;
  const row = await chatReviewFor(scope, workflowId);
  if (!row || !sameMembers(scope, row, actions)) return null;
  const access = displaysFor(scope, row, actions) ? "review" : "read";
  return await stillCurrent(scope) ? access : null;
}

export function publicReceipt(action: PendingActionRecord) {
  const receipt = action.result_receipt;
  if (!receipt) return null;
  if (action.state === "failed" && receipt.status === "not_published") return { status: "not_published" };
  const sha = receipt.commit_sha;
  return action.state === "applied" && typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha) && sha !== action.base_head_sha
    ? { status: "published", commit_sha: sha } : null;
}

export async function chatApproval(session: Session, workflowId: string) {
  if (!approvalSources().includes("chat")) return null;
  const scope = await currentScope(session.userId, session);
  if (!scope) return null;
  const before = await chatReviewFor(scope, workflowId);
  if (!before) return null;
  const load = (state: ReviewRow["state"]) => listPendingActionsForWorkflow({
    workspaceId: scope.workspaceId, workflowId,
    includePreview: Boolean(scope.managementId) && (state === "active" || state === "unverified"),
  });
  let actions = await load(before.state);
  // Recheck identity, membership and lifecycle after loading the selected
  // actions. A concurrent resolution cannot turn a stale preview into a retry.
  let row = await chatReviewFor(scope, workflowId);
  if (row && (before.state !== row.state || actions.some(action => row?.states[action.id] !== action.state))) {
    actions = await load(row.state);
    row = await chatReviewFor(scope, workflowId);
  }
  if (!row || !sameMembers(scope, row, actions) || actions.some(action => row?.states[action.id] !== action.state)
    || !await stillCurrent(scope, session)) return null;
  const displays = displaysFor(scope, row, actions);
  const state = displays ? "active" : row.state === "active" ? "invalidated" : row.state;
  const stats = displays && reviewStats("change_set", displays.flatMap(display => display.review.operations));
  const heads = new Set(actions.map(action => action.base_head_sha));
  return {
    scope: publicScope(scope),
    item: item("chat", { ...row, ...stats, state }),
    target: {
      repository_id: scope.repositoryId, branch: scope.branch, base_head_sha: heads.size === 1 ? actions[0].base_head_sha : null,
    },
    actions: actions.map((action, index) => {
      const { metadata: _private, ...summary } = summarizePendingAction(action);
      if (row.unsent_ids?.includes(action.id)) {
        return {
          ...summary, state: "failed" as const, display_summary: {}, result_receipt: { status: "not_published" },
          failure_code: "DISPATCH_NOT_STARTED", reconciliation_required: false,
        };
      }
      return {
        ...summary, display_summary: displays?.[index] ?? {}, result_receipt: publicReceipt(action),
        failure_code: action.failure_code && /^[A-Z0-9_]{2,80}$/.test(action.failure_code) ? action.failure_code : null,
        reconciliation_required: Boolean(row.uncertain_ids?.includes(action.id)),
      };
    }),
  };
}
