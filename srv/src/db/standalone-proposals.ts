import { sql } from "drizzle-orm";
import { config } from "../config.js";
import { pendingBodies } from "../lib/standalone-proposal-memory.js";
import { getDb } from "./drizzle.js";
import { getPool } from "./pool.js";

type Transaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

// The composite connection FK pins workspace, owner, source, branch and layout.
// Check the membership role as well. It can change without breaking that FK.
export const liveProposalConnection = `
  SELECT 1 FROM mcp_connections c
  JOIN workspace_members m ON m.workspace_id=c.workspace_id AND m.user_id=c.user_id
  WHERE c.id=p.connection_id AND c.status='active' AND c.revoked_at IS NULL
    AND c.user_id=p.owner_user_id AND c.workspace_id=p.workspace_id AND m.role='owner'
    AND ${config.standalone ? "c.standalone_source_id" : "c.repository_id"}=p.repository_id AND c.branch=p.branch
    AND c.config_revision=p.config_revision`;

// A developer token authorizes preparation only. Its identifier stays in
// process memory so revoking one credential can retire its active previews.
export function liveProposalIssuer(param: "$3" | "$4" | "$17"): string {
  if (!config.standalone) {
    // The issuer identifier is server-generated, kept only with the pending
    // envelope. OAuth uses a JSON tuple of non-secret client metadata.
    return `CASE WHEN left(${param}::text,1)='{' THEN EXISTS (
      SELECT 1 FROM "oauthClient" client
      JOIN "oauthClientResource" r ON r."clientId"=client."clientId"
      JOIN mcp_connections c ON c.resource=r."resourceId"
      WHERE c.id=p.connection_id AND client."userId"=p.owner_user_id AND client.disabled IS NOT TRUE
        AND client."clientId"=(${param}::text::jsonb->>'clientId')
        AND CASE WHEN client.metadata->>'token_generation' IS NOT NULL
          THEN client.metadata->>'token_generation'=(${param}::text::jsonb->>'generation')
          ELSE (${param}::text::jsonb->>'issuedAt')::bigint>=COALESCE((client.metadata->>'tokens_valid_after')::bigint,0)
        END FOR SHARE OF client,r
    ) ELSE EXISTS (
      SELECT 1 FROM mcp_developer_tokens t WHERE t.id=${param} AND t.connection_id=p.connection_id
        AND t.revoked_at IS NULL AND t.expires_at>clock_timestamp()
        AND t.scopes @> ARRAY['ledger:read','ledger:propose'] FOR SHARE
    ) END`;
  }
  return `EXISTS (SELECT 1 FROM mcp_developer_tokens t
    WHERE t.id=${param} AND t.connection_id=p.connection_id AND t.revoked_at IS NULL
      AND t.expires_at > clock_timestamp() AND t.scopes=ARRAY['ledger:read','ledger:propose'] FOR SHARE)`;
}

export async function hasLiveStandaloneBinding(id: string, ownerId: string, state: "active" | "queued"): Promise<boolean> {
  const result = await getPool().query(
    `SELECT 1 FROM mcp_proposals p WHERE id=$1 AND owner_user_id=$2 AND payload_storage='memory'
       AND state=$3 AND expires_at > clock_timestamp() AND EXISTS (${liveProposalConnection})
       AND ${liveProposalIssuer("$4")}`,
    [id, ownerId, state, pendingBodies.issuer(id) ?? null],
  );
  return result.rowCount === 1;
}

// Lock proposals before operations, matching approval. Once dispatch started,
// no absence of local data can prove that publication failed.
async function retire(tx: Transaction, ids: string[], reason: "PROPOSAL_REVOKED" | "PREVIEW_REQUIRED" | "PROPOSAL_EXPIRED") {
  if (!ids.length) return 0;
  const locked = await tx.execute<{id: string}>(sql`SELECT id FROM mcp_proposals
    WHERE id IN ${ids} AND payload_storage='memory' AND state IN ('active','queued','dispatching')
    ORDER BY id FOR UPDATE`);
  const pending = locked.rows.map(row => row.id);
  if (!pending.length) return 0;
  await tx.execute(sql`UPDATE mcp_operations SET
    state=CASE WHEN dispatch_started_at IS NULL THEN 'cancelled' ELSE 'reconciliation_required' END,
    failure_code=CASE WHEN dispatch_started_at IS NULL THEN ${reason} ELSE 'DISPATCH_OUTCOME_UNKNOWN' END,
    resolved_at=CASE WHEN dispatch_started_at IS NULL THEN NOW() END,
    lease_id=NULL, lease_expires_at=NULL, updated_at=NOW()
    WHERE proposal_id IN ${pending} AND state IN ('queued','dispatching')`);
  await tx.execute(sql`UPDATE mcp_proposals p SET
    state=CASE WHEN o.state='reconciliation_required' THEN o.state
      WHEN ${reason}='PROPOSAL_EXPIRED' THEN 'expired' ELSE 'invalidated' END,
    failure_code=COALESCE(o.failure_code, ${reason}),
    terminal_at=CASE WHEN o.state='reconciliation_required' THEN NULL ELSE NOW() END, updated_at=NOW()
    FROM (SELECT q.id, op.state, op.failure_code FROM mcp_proposals q
      LEFT JOIN mcp_operations op ON op.proposal_id=q.id WHERE q.id IN ${pending}) o
    WHERE p.id=o.id`);
  for (const id of pending) pendingBodies.drop(id);
  return pending.length;
}

export async function invalidateStandaloneProposals(tx: Transaction, connectionIds: string[]): Promise<void> {
  if (!connectionIds.length) return;
  const rows = await tx.execute<{id: string}>(sql`SELECT id FROM mcp_proposals
    WHERE connection_id IN ${connectionIds} AND payload_storage='memory'
      AND state IN ('active','queued','dispatching')`);
  await retire(tx, rows.rows.map(row => row.id), "PROPOSAL_REVOKED");
}

export function retireStandaloneProposal(id: string, reason: Parameters<typeof retire>[2]) {
  pendingBodies.drop(id);
  return getDb().transaction(tx => retire(tx, [id], reason));
}

export async function retireTokenPreviews(tokenId: string): Promise<void> {
  const ids = pendingBodies.issuedBy(tokenId);
  if (ids.length) await getDb().transaction(tx => retire(tx, ids, "PROPOSAL_REVOKED"));
}

/** Run before accepting requests, then periodically to observe CLI rebinds.
 * There is deliberately no transition back to the dispatch queue. */
export async function sweepStandaloneProposals(startup = false): Promise<number> {
  if (!config.standalone && !(await getPool().query("SELECT 1 FROM mcp_proposals WHERE payload_storage='memory' LIMIT 1")).rowCount) return 0;
  const result = await getPool().query<{
    id: string; active: boolean; expired: boolean; authorized: boolean; dispatched: boolean; timed_out: boolean;
  }>(`SELECT p.id, p.state IN ('active','queued','dispatching') AS active,
      p.expires_at <= NOW() AS expired, EXISTS (${liveProposalConnection}) AS authorized,
      o.dispatch_started_at IS NOT NULL AS dispatched, o.lease_expires_at <= NOW() AS timed_out
    FROM mcp_proposals p LEFT JOIN mcp_operations o ON o.proposal_id=p.id
    WHERE p.payload_storage='memory'
      AND (p.state IN ('active','queued','dispatching') OR p.terminal_at > NOW() - INTERVAL '30 minutes')`);
  let retired = 0;
  for (const row of result.rows) {
    if (!row.active) { pendingBodies.drop(row.id); continue; }
    if (row.dispatched && !startup && !row.timed_out && row.authorized) continue;
    if (startup || !row.authorized || row.expired || row.timed_out || !pendingBodies.read(row.id)) {
      retired += await retireStandaloneProposal(row.id,
        !row.authorized ? "PROPOSAL_REVOKED" : row.expired ? "PROPOSAL_EXPIRED" : "PREVIEW_REQUIRED");
    }
  }
  // Includes resolved operation receipts via ON DELETE CASCADE. Preserve
  // unresolved publications and their markers until explicitly reconciled.
  await getPool().query(`DELETE FROM mcp_proposals WHERE payload_storage='memory'
    AND state IN ('succeeded','rejected','failed','expired','invalidated')
    AND terminal_at <= NOW() - INTERVAL '90 days'`);
  return retired;
}
