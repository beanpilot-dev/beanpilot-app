import { sql } from "drizzle-orm";
import { config } from "../config.js";
import { pendingBodies } from "../lib/standalone-proposal-memory.js";
import { getDb } from "./drizzle.js";
import { getPool } from "./pool.js";
import { liveProposalConnection } from "./mcp-proposal-access.js";

type Transaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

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
