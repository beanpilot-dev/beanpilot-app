import { randomUUID } from "node:crypto";
import { getPool } from "./pool.js";

export type WorkspaceActivityType = "github_check" | "mcp_connection" | "publication" | "ledger_access";
export type WorkspaceActivityOutcome = "healthy" | "recovered" | "app_removed" | "suspended" | "access_removed" | "unavailable" | "connected" | "revoked" | "published" | "read_only" | "installed" | "adopted" | "disabled";

export interface WorkspaceActivityInput {
  eventKey: string;
  userId: string;
  workspaceId: string;
  type: WorkspaceActivityType;
  outcome: WorkspaceActivityOutcome;
  requestId?: string | null;
  referenceId?: string | null;
  revision?: string | null;
}

export interface WorkspaceActivityRecord {
  id: string;
  type: WorkspaceActivityType;
  outcome: WorkspaceActivityOutcome;
  occurred_at: string;
  request_id: string | null;
  reference_id: string | null;
  revision: string | null;
}

const eventKeyPattern = /^(?:ledger\.access|github\.check|mcp\.connection\.(?:created|revoked)|publication\.(?:chat|mcp)):[A-Za-z0-9_.:-]{8,128}$/;
const requestIdPattern = /^[A-Za-z0-9._:-]{8,128}$/;
const referenceIdPattern = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|mcpp_[a-f0-9]{32})$/i;
const revisionPattern = /^[a-f0-9]{40}$/i;
const retentionClause = "occurred_at < NOW() - INTERVAL '90 days'";

/** Run on startup and hourly so quiet workspaces also lose expired records. */
export async function pruneExpiredWorkspaceActivity(): Promise<void> {
  await getPool().query(`DELETE FROM workspace_activity WHERE ${retentionClause}`);
}

/** Persist only allowlisted event metadata. The unique event key makes retries harmless. */
export async function recordWorkspaceActivity(input: WorkspaceActivityInput): Promise<void> {
  if (!eventKeyPattern.test(input.eventKey)) throw new Error("Invalid workspace activity event key");
  const referenceId = input.referenceId && referenceIdPattern.test(input.referenceId) ? input.referenceId : null;
  const requestId = input.requestId && requestIdPattern.test(input.requestId) ? input.requestId : null;
  const revision = input.revision && revisionPattern.test(input.revision) ? input.revision.toLowerCase() : null;
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Serialize insertion and pruning within one workspace so concurrent
    // events cannot leave the workspace over its row cap.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [input.workspaceId]);
    await client.query(
      `INSERT INTO workspace_activity (id, event_key, user_id, workspace_id, actor_id, event_type, outcome, request_id, reference_id, revision)
       VALUES ($1, $2, $3, $4, $3, $5, $6, $7, $8, $9)
       ON CONFLICT (event_key) DO NOTHING`,
      [randomUUID(), input.eventKey, input.userId, input.workspaceId, input.type, input.outcome, requestId, referenceId, revision],
    );
    await client.query(`DELETE FROM workspace_activity WHERE workspace_id = $1 AND (
      ${retentionClause} OR id IN (
        SELECT id FROM workspace_activity WHERE workspace_id = $1
        ORDER BY occurred_at DESC, id DESC OFFSET 100
      )
    )`, [input.workspaceId]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function listWorkspaceActivity(userId: string, workspaceId: string, limit = 20): Promise<WorkspaceActivityRecord[]> {
  const bounded = Math.min(Math.max(Math.trunc(limit), 1), 20);
  const result = await getPool().query<{
    id: string; event_type: WorkspaceActivityType; outcome: WorkspaceActivityOutcome; occurred_at: Date;
    request_id: string | null; reference_id: string | null; revision: string | null;
  }>(
    `SELECT id, event_type, outcome, occurred_at, request_id, reference_id, revision
     FROM (
       SELECT id, event_type, outcome, occurred_at, request_id, reference_id, revision,
         lag(outcome) OVER (PARTITION BY event_type ORDER BY occurred_at, id) AS previous
       FROM workspace_activity WHERE user_id = $1 AND workspace_id = $2
         AND occurred_at >= NOW() - INTERVAL '90 days'
     ) activity
     WHERE event_type <> 'github_check'
       OR (outcome <> 'healthy' AND (outcome = 'recovered' OR previous IS DISTINCT FROM outcome))
     ORDER BY occurred_at DESC, id DESC LIMIT $3`,
    [userId, workspaceId, bounded],
  );
  return result.rows.map((row) => ({
    id: row.id,
    type: row.event_type,
    outcome: row.outcome,
    occurred_at: row.occurred_at.toISOString(),
    request_id: row.request_id,
    reference_id: row.reference_id,
    revision: row.revision,
  }));
}
