import { config } from "../config.js";
import { liveChatReviews } from "../lib/standalone-chat-reviews.js";
import { pendingBodies } from "../lib/standalone-proposal-memory.js";
import type { ReviewKind } from "../services/approval-preview.js";
import { liveProposalConnection, liveProposalIssuer } from "./mcp-proposal-access.js";
import { getPool } from "./pool.js";

export type ApprovalSource = "chat" | "mcp";
export type ApprovalSection = "pending" | "follow_up" | "recent";
export type ApprovalState = "active" | "preparing" | "queued" | "publishing" | "reconciliation_required"
  | "published" | "rejected" | "expired" | "invalidated" | "failed" | "partial" | "unverified" | "superseded";

export interface ApprovalScope {
  userId: string;
  workspaceId: string;
  hostedBindingId: string | null;
  standaloneBindingId: string | null;
  repositoryId: string;
  branch: string;
  revision: string;
  managementId: string | null;
}

export interface ReviewRow {
  id: string;
  conversation_id: string | null;
  source_name: string | null;
  state: ApprovalState;
  run_state: "processing" | "waiting_for_review" | "failed" | null;
  kind: ReviewKind;
  counts: number[] | null;
  created_at: Date;
  updated_at: Date;
  expires_at: Date;
}

export interface PageRequest {
  section: ApprovalSection;
  source: ApprovalSource | "all";
  limit: number;
  cursor?: { rank: number; key: string };
}

// These are caller-independent fragments. The scope comes from the current
// owner binding, never from URL parameters. No row locks or body columns in
// this read model. An empty in-process store can never recover a review.
const inputs = `
  actor AS (SELECT $1::text AS user_id, $2::text AS workspace_id, $3::text AS hosted_binding,
    $4::text AS standalone_binding, $5::text AS repository_id, $6::text AS branch,
    $7::text AS revision, $8::text AS management_id),
  live AS (SELECT * FROM jsonb_to_recordset($9::jsonb)
    AS entries(id text, issuer text, expires bigint, kind text, counts integer[]))`;

function params(scope: ApprovalScope, source: ApprovalSource) {
  return [scope.userId, scope.workspaceId, scope.hostedBindingId, scope.standaloneBindingId,
    scope.repositoryId, scope.branch, scope.revision, scope.managementId,
    JSON.stringify(source === "chat" ? liveChatReviews() : pendingBodies.liveReviews())];
}

const ownedConversation = `c.user_id=s.user_id AND c.workspace_id=s.workspace_id
  AND c.hosted_binding_id IS NOT DISTINCT FROM s.hosted_binding
  AND c.standalone_binding_id IS NOT DISTINCT FROM s.standalone_binding`;

const ownedProposal = `p.owner_user_id=s.user_id AND p.workspace_id=s.workspace_id
  AND p.repository_id=s.repository_id AND p.branch=s.branch AND p.config_revision=s.revision`;

// Only a completed publication on this very binding is evidence of a replaced
// base. A validation snapshot may predate several successful writes. Never
// compare to it, or infer a conflict across repositories sharing a commit.
const replacedBases = `replaced AS (
  SELECT base_head_sha, max(completed) AS completed FROM (
    SELECT a.base_head_sha, a.resolved_at AS completed FROM actor s
    JOIN conversations c ON ${ownedConversation}
    JOIN pending_actions a ON a.conversation_id=c.id AND a.workspace_id=s.workspace_id
    WHERE a.state='applied' AND a.review_management_id=s.management_id
    UNION ALL
    SELECT p.base_head_sha, p.terminal_at AS completed FROM actor s
    JOIN mcp_proposals p ON ${ownedProposal}
    WHERE p.state='succeeded' AND p.review_management_id=s.management_id
  ) successes GROUP BY base_head_sha
)`;

const uncertainDispatch = `a.reconciliation_required_at IS NOT NULL OR
  ((a.lease_expires_at IS NULL OR a.lease_expires_at<=statement_timestamp())
    AND (a.hosted_dispatch_state IS DISTINCT FROM 'reserved' OR a.standalone_dispatched_at IS NOT NULL))`;
const unsentDispatch = `a.hosted_dispatch_state='reserved' AND a.standalone_dispatched_at IS NULL
  AND (a.lease_expires_at IS NULL OR a.lease_expires_at<=statement_timestamp())`;

// The caller checks the conversation's current owner and binding before and
// after delivery. A still-running publication can outlive the preview or its
// model turn. Return identifiers only, without re-reading sealed bodies.
export async function conversationPublications(conversationId: string) {
  const { rows } = await getPool().query<{
    workflow_id: string;
    state: "publishing" | "queued" | "confirming_receipt" | "reconciliation_required";
  }>(`SELECT w.id AS workflow_id,
      CASE WHEN bool_or(a.state IN ('claimed','applying') AND (${uncertainDispatch})) THEN 'reconciliation_required'
           WHEN bool_or(a.state='applying' AND (${unsentDispatch}) IS NOT TRUE) THEN 'publishing'
           WHEN bool_or(a.state='claimed' AND (${unsentDispatch}) IS NOT TRUE) THEN 'queued'
           ELSE 'confirming_receipt' END AS state
    FROM conversations c JOIN workflows w ON w.conversation_id=c.id AND w.workspace_id=c.workspace_id
    JOIN pending_actions a ON a.workflow_id=w.id AND a.conversation_id=c.id AND a.workspace_id=c.workspace_id
    WHERE c.id=$1 AND w.protocol_mode='pending_action'
      AND (a.state IN ('claimed','applying') OR a.receipt_pending)
    GROUP BY w.id ORDER BY w.id`, [conversationId]);
  return rows;
}

function chatReviews(target: "workflow" | "conversation" | "list", openOnly: boolean) {
  return `members AS (
    SELECT w.id, w.status AS workflow_status, c.id AS conversation_id,
      a.id AS action_id, a.payload_digest, a.state, a.created_at, a.updated_at, a.expires_at,
      creator.status AS creator_status, followup.status AS followup_status,
      a.workspace_id=w.workspace_id AND a.conversation_id=c.id AS valid_scope,
      -- Only a guarded, unsent reservation is proof that Git was not called.
      -- Pre-migration claims have no such proof. A timeout never frees a claim.
      ${uncertainDispatch} AS uncertain,
      ${unsentDispatch} AS unsent,
      a.review_management_id IS NULL AS missing_grant,
      a.review_management_id IS DISTINCT FROM s.management_id OR s.management_id IS NULL AS revoked,
      r.completed>=a.created_at AS stale,
      ${config.standalone ? "l.id IS NULL" : "false"} AS missing_preview,
      ${config.standalone ? "l.kind, l.counts" : "a.review_kind AS kind, a.review_counts AS counts"}
    FROM actor s
    JOIN conversations c ON ${ownedConversation}
    JOIN workflows w ON w.conversation_id=c.id AND w.workspace_id=s.workspace_id
    JOIN pending_actions a ON a.workflow_id=w.id
    LEFT JOIN agent_runs creator ON creator.id=coalesce(a.creating_run_id,w.created_by_run_id)
      AND creator.conversation_id=c.id AND creator.workflow_id=w.id
    LEFT JOIN agent_runs followup ON followup.triggering_action_id=a.id AND followup.conversation_id=c.id
      AND followup.agent_version='srv-post-publication'
    LEFT JOIN replaced r ON r.base_head_sha=a.base_head_sha
    ${config.standalone ? `LEFT JOIN live l ON l.id=a.id AND l.issuer=c.id
      AND l.expires=extract(epoch FROM a.expires_at)*1000` : ""}
    WHERE w.protocol_mode='pending_action'
      ${target === "workflow" ? "AND w.id=$10" : target === "conversation" ? "AND c.id=$10" : ""}
      ${openOnly ? `AND EXISTS (SELECT 1 FROM pending_actions candidate WHERE candidate.workflow_id=w.id
        AND candidate.workspace_id=s.workspace_id AND candidate.state IN ('active','claimed','applying'))` : ""}
  ), reviews AS (
    SELECT id, conversation_id,
      min(created_at) AS created_at, max(updated_at) AS updated_at, min(expires_at) AS expires_at,
      CASE WHEN bool_or(uncertain AND state IN ('claimed','applying')) THEN 'reconciliation_required'
           WHEN bool_or(state='applying' AND unsent IS NOT TRUE) THEN 'publishing'
           WHEN bool_or(state='claimed' AND unsent IS NOT TRUE) THEN 'queued'
           WHEN bool_and(state='applied') THEN 'published'
           WHEN bool_or(state='applied') THEN 'partial'
           WHEN bool_or(state='failed' OR (unsent AND state IN ('claimed','applying'))) THEN 'failed'
           WHEN bool_or(state='superseded') THEN 'superseded'
           WHEN bool_or(state='discarded') THEN 'rejected'
           WHEN bool_or(state='expired') OR min(expires_at)<=statement_timestamp() THEN 'expired'
           WHEN workflow_status<>'active' OR bool_or(stale OR missing_preview) THEN 'invalidated'
           WHEN bool_or(creator_status IN ('failed','cancelled')) THEN 'failed'
           WHEN bool_or(creator_status IN ('queued','running')) THEN 'preparing'
           WHEN bool_or(missing_grant OR kind IS NULL) THEN 'unverified'
           WHEN bool_or(revoked) THEN 'invalidated'
           ELSE 'active' END AS state,
      CASE WHEN bool_and(state='applied') THEN
             CASE WHEN bool_or(followup_status IN ('queued','running')) THEN 'processing'
                  WHEN bool_or(followup_status IN ('failed','cancelled')) THEN 'failed' END
           WHEN bool_and(state='active') AND min(expires_at)>statement_timestamp() THEN
             CASE WHEN bool_or(creator_status IN ('queued','running')) THEN 'processing'
                  WHEN bool_or(creator_status IN ('failed','cancelled')) THEN 'failed'
                  ELSE 'waiting_for_review' END END AS run_state,
      CASE WHEN count(kind)=count(*) AND min(kind)=max(kind) THEN min(kind) ELSE 'change_set' END AS kind,
      CASE WHEN count(counts)=count(*) THEN ARRAY[sum(counts[1]), sum(counts[2]), sum(counts[3])]::integer[] END AS counts
      ${target !== "list" ? ", jsonb_object_agg(action_id,payload_digest) AS digests" : ""}
      ${target === "workflow" ? `, jsonb_object_agg(action_id,state) AS states,
        array_agg(action_id) FILTER (WHERE uncertain AND state IN ('claimed','applying')) AS uncertain_ids,
        array_agg(action_id) FILTER (WHERE unsent AND NOT uncertain AND state IN ('claimed','applying')) AS unsent_ids` : ""}
    FROM members GROUP BY id, conversation_id, workflow_status
    HAVING bool_and(valid_scope)
  )`;
}

function mcpReviews(openOnly: boolean) {
  return `proposals AS (
    SELECT p.id, p.owner_user_id, p.connection_id, p.state, p.expires_at, p.created_at,
      greatest(p.updated_at,o.updated_at) AS updated_at, o.state AS operation_state,
      o.dispatch_started_at IS NOT NULL AND (o.lease_expires_at IS NULL OR o.lease_expires_at<=statement_timestamp()) AS dispatch_lost,
      p.review_management_id IS NULL AS missing_grant,
      p.review_management_id IS DISTINCT FROM s.management_id OR s.management_id IS NULL AS revoked,
      r.completed>=p.created_at AS stale,
      CASE WHEN p.payload_storage='memory' THEN l.issuer ELSE p.review_issuer END AS issuer,
      CASE WHEN p.payload_storage='memory' THEN l.id IS NULL ELSE p.encrypted_payload IS NULL END AS missing_preview,
      CASE WHEN p.action_type='guide_change' THEN 'guide_change'
           WHEN p.payload_storage='memory' THEN l.kind ELSE p.review_kind END AS kind,
      CASE WHEN p.payload_storage='memory' THEN l.counts ELSE p.review_counts END AS counts
    FROM actor s
    JOIN mcp_proposals p ON ${ownedProposal}
    LEFT JOIN mcp_operations o ON o.proposal_id=p.id AND o.owner_user_id=p.owner_user_id
    LEFT JOIN live l ON p.payload_storage='memory' AND l.id=p.id AND l.expires=extract(epoch FROM p.expires_at)*1000
    LEFT JOIN replaced r ON r.base_head_sha=p.base_head_sha
    WHERE (p.state<>'active' OR EXISTS (${liveProposalConnection}))
      ${openOnly ? "AND p.state IN ('active','queued','dispatching','reconciliation_required')" : ""}
  ), reviews AS (
    SELECT id, NULL::text AS conversation_id, NULL::text AS run_state, connection_id, created_at, updated_at, expires_at, kind, counts,
      CASE WHEN state='reconciliation_required' OR operation_state='reconciliation_required'
             OR (dispatch_lost AND operation_state IN ('queued','dispatching')) THEN 'reconciliation_required'
           WHEN state='dispatching' OR operation_state='dispatching' THEN 'publishing'
           WHEN state='queued' OR operation_state='queued' THEN 'queued'
           WHEN state='succeeded' THEN 'published'
           WHEN state<>'active' THEN state
           WHEN expires_at<=statement_timestamp() THEN 'expired'
           WHEN stale OR missing_preview OR operation_state IS NOT NULL THEN 'invalidated'
           WHEN missing_grant OR issuer IS NULL OR kind IS NULL THEN 'unverified'
           WHEN revoked OR NOT (${liveProposalIssuer("p.issuer")}) THEN 'invalidated'
           ELSE 'active' END AS state
    FROM proposals p
  )`;
}

function queryFor(source: ApprovalSource, openOnly: boolean) {
  return `WITH ${inputs}, ${replacedBases},
    ${source === "chat" ? chatReviews("list", openOnly) : mcpReviews(openOnly)}`;
}

export async function summaryFor(scope: ApprovalScope, source: ApprovalSource) {
  const enabled = source === "chat" && !config.llmApiKey && !config.personalModels
    ? `EXISTS (SELECT 1 FROM actor s JOIN conversations c ON ${ownedConversation})` : "true";
  // Only a cache invalidation hint. A count alone misses a simultaneous
  // expiry in one conversation and creation in another. Keep the aggregate
  // fixed-size and never send a list of workflow IDs in the summary.
  const badgeVersion = source === "chat"
    ? "to_hex(bit_xor(hashtextextended(id::text,0)) FILTER (WHERE state='active'))" : "NULL::text";
  const { rows } = await getPool().query<{
    pending: number; reconciliation: number; expiry: Date | null; enabled: boolean; badge_version: string | null;
  }>(
    `${queryFor(source, true)}
    SELECT ${enabled} AS enabled, count(*) FILTER (WHERE state='active')::int AS pending,
      ${badgeVersion} AS badge_version,
      count(*) FILTER (WHERE state='reconciliation_required')::int AS reconciliation,
      min(expires_at) FILTER (WHERE state='active') AS expiry FROM reviews`, params(scope, source));
  return { ...rows[0], source };
}

export async function pendingByConversation(scope: ApprovalScope) {
  const { rows } = await getPool().query<{ conversation_id: string; count: number }>(
    `${queryFor("chat", true)}
    SELECT conversation_id, count(*)::int AS count FROM reviews WHERE state='active' GROUP BY conversation_id`,
    params(scope, "chat"));
  return new Map(rows.map(row => [row.conversation_id, row.count]));
}

export async function demoPendingByConversation(userId: string, workspaceId: string) {
  const { rows } = await getPool().query<{ conversation_id: string; count: number }>(
    `SELECT c.id AS conversation_id,count(DISTINCT a.workflow_id)::int AS count
    FROM conversations c JOIN pending_actions a ON a.workspace_id=c.workspace_id AND a.conversation_id=c.id
    WHERE c.user_id=$1 AND c.workspace_id=$2 AND a.state='active' AND a.expires_at>statement_timestamp()
    GROUP BY c.id`, [userId, workspaceId]);
  return new Map(rows.map(row => [row.conversation_id, row.count]));
}

const followUp = "('preparing','queued','publishing','reconciliation_required')";
const sectionFilter: Record<ApprovalSection, string> = {
  pending: "state='active'",
  follow_up: `state IN ${followUp}`,
  recent: `state<>'active' AND state NOT IN ${followUp}`,
};

export interface PageRow extends ReviewRow {
  rank: number;
  key: string;
}

export async function pageFor(scope: ApprovalScope, source: ApprovalSource, request: PageRequest) {
  // Milliseconds and byte order match the client-independent JS merge. Load
  // only page labels, and return a total even for a cursor past the last row.
  const order = request.section === "pending"
    ? "floor(extract(epoch FROM expires_at)*1000)" : "-floor(extract(epoch FROM updated_at)*1000)";
  const label = source === "chat"
    ? "LEFT JOIN conversations c ON c.id=p.conversation_id"
    : "LEFT JOIN mcp_connections c ON c.id=p.connection_id AND c.workspace_id=$2 AND c.user_id=$1 AND c.status='active' AND c.revoked_at IS NULL";
  const { rows } = await getPool().query<PageRow & { total: number }>(
    `${queryFor(source, request.section !== "recent")},
    filtered AS (SELECT reviews.*, (${order})::float8 AS rank, ('${source}:'||id) COLLATE "C" AS key
      FROM reviews WHERE ${sectionFilter[request.section]}),
    page AS (SELECT * FROM filtered WHERE $11::float8 IS NULL OR (rank,key)>($11,$12::text COLLATE "C")
      ORDER BY rank,key LIMIT $10::int)
    SELECT totals.total, p.id, p.conversation_id, p.state, p.run_state, p.kind, p.counts, p.created_at,
      p.updated_at, p.expires_at, p.rank, p.key, left(${source === "chat" ? "c.name" : "c.label"},180) AS source_name
    FROM (SELECT count(*)::int AS total FROM filtered) totals LEFT JOIN page p ON true ${label}
    ORDER BY p.rank,p.key`,
    [...params(scope, source), request.limit + 1, request.cursor?.rank ?? null, request.cursor?.key ?? null]);
  return { total: rows[0].total, rows: rows.filter(row => row.id) };
}

export async function chatReviewFor(scope: ApprovalScope, workflowId: string) {
  const { rows } = await getPool().query<ReviewRow & {
    digests: Record<string, string>; states: Record<string, string>; uncertain_ids: string[] | null; unsent_ids: string[] | null;
  }>(
    `WITH ${inputs}, ${replacedBases}, ${chatReviews("workflow", false)}
     SELECT r.*, left(c.name,180) AS source_name FROM reviews r JOIN conversations c ON c.id=r.conversation_id`,
    [...params(scope, "chat"), workflowId]);
  return rows[0] ?? null;
}

export async function activeInlineReviews(scope: ApprovalScope, conversationId: string) {
  const { rows } = await getPool().query<{ id: string; digests: Record<string, string> }>(
    `WITH ${inputs}, ${replacedBases}, ${chatReviews("conversation", true)}
    SELECT id,digests FROM reviews WHERE state='active'`, [...params(scope, "chat"), conversationId]);
  return rows;
}

export async function replacedMcpBase(scope: ApprovalScope, id: string) {
  const { rowCount } = await getPool().query(
    `WITH ${inputs}, ${replacedBases}
     SELECT 1 FROM actor s JOIN mcp_proposals p ON ${ownedProposal}
     JOIN replaced r ON r.base_head_sha=p.base_head_sha AND r.completed>=p.created_at
     WHERE p.id=$10 AND p.state='active'`, [...params(scope, "mcp"), id]);
  return rowCount === 1;
}
