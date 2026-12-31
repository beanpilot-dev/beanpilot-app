import { randomUUID } from "node:crypto";
import type { PoolClient, QueryResultRow } from "pg";
import { getPool } from "./pool.js";
import { config } from "../config.js";
import { liveProposalConnection, liveProposalIssuer } from "./mcp-proposal-access.js";
import type { ReviewStats } from "../services/approval-preview.js";

export type ProposalState =
  | "active"
  | "queued"
  | "dispatching"
  | "succeeded"
  | "rejected"
  | "expired"
  | "invalidated"
  | "failed"
  | "reconciliation_required";

export type OperationState =
  | "queued"
  | "dispatching"
  | "succeeded"
  | "failed"
  | "reconciliation_required"
  | "cancelled";

export interface StoredProposal {
  id: string;
  ownerUserId: string;
  connectionId: string;
  workspaceId: string;
  repositoryId: string;
  branch: string;
  configRevision: string;
  baseHeadSha: string;
  actionType: string;
  schemaVersion: string;
  state: ProposalState;
  payloadDigest: string;
  integrityDigest: string;
  payloadStorage: "hosted" | "memory";
  encryptedPayload: string | null;
  encryptionKeyVersion: string;
  approvalIdempotencyKey: string | null;
  approvedByUserId: string | null;
  approvedAt: Date | null;
  rejectionReason: string | null;
  failureCode: string | null;
  expiresAt: Date;
  terminalAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface StoredOperation {
  id: string;
  proposalId: string;
  ownerUserId: string;
  state: OperationState;
  idempotencyKey: string;
  requestId: string | null;
  attempt: number;
  leaseId: string | null;
  leaseExpiresAt: Date | null;
  dispatchStartedAt: Date | null;
  receipt: Record<string, unknown> | null;
  failureCode: string | null;
  createdAt: Date;
  updatedAt: Date;
  resolvedAt: Date | null;
}

export interface CreateProposalRow {
  id?: string;
  issuerId?: string;
  reviewManagementId?: string | null;
  reviewStats?: ReviewStats;
  ownerUserId: string;
  connectionId: string;
  workspaceId: string;
  repositoryId: string;
  branch: string;
  configRevision: string;
  baseHeadSha: string;
  actionType: string;
  schemaVersion: string;
  payloadDigest: string;
  integrityDigest: string;
  encryptedPayload: string | null;
  encryptionKeyVersion: string;
  expiresAt: Date;
}

export async function insertProposal(input: CreateProposalRow): Promise<StoredProposal> {
  const id = input.id ?? `mcpp_${randomUUID().replaceAll("-", "")}`;
  const memory = config.standalone || input.actionType === "guide_change";
  if (memory !== (input.encryptedPayload === null)) throw new Error("Invalid proposal storage");
  // A concurrent revocation must either see this proposal or prevent its creation.
  const guard = `
    FROM (SELECT $2::text AS owner_user_id, $3::text AS connection_id, $4::text AS workspace_id,
      $5::text AS repository_id, $6::text AS branch, $7::text AS config_revision) p
    WHERE EXISTS (${liveProposalConnection} FOR SHARE OF c,m)
      AND ${liveProposalIssuer("$17")}`;
  const result = await getPool().query<ProposalDbRow>(
    `INSERT INTO mcp_proposals (
       id, owner_user_id, connection_id, workspace_id, repository_id, branch,
       config_revision, base_head_sha, action_type, schema_version, state,
       payload_digest, integrity_digest, encrypted_payload, encryption_key_version,
       expires_at, payload_storage, review_issuer, review_management_id, review_kind, review_counts
     ) SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'active',$11,$12,$13,$14,$15,$16,
       CASE WHEN $16='hosted' THEN $17 END,$18,$19,$20 ${guard}
     ON CONFLICT (id) DO NOTHING
     RETURNING *`,
    [
      id,
      input.ownerUserId,
      input.connectionId,
      input.workspaceId,
      input.repositoryId,
      input.branch,
      input.configRevision,
      input.baseHeadSha,
      input.actionType,
      input.schemaVersion,
      input.payloadDigest,
      input.integrityDigest,
      input.encryptedPayload,
      input.encryptionKeyVersion,
      input.expiresAt,
      memory ? "memory" : "hosted",
      input.issuerId ?? null,
      input.reviewManagementId ?? null,
      memory ? null : input.reviewStats?.kind ?? null,
      memory ? null : input.reviewStats?.counts ?? null,
    ],
  );
  if (result.rows[0]) return mapProposal(result.rows[0]);
  throw new Error("Proposal connection unavailable");
}

export async function getProposalById(id: string, client?: PoolClient): Promise<StoredProposal | null> {
  const result = await (client ?? getPool()).query<ProposalDbRow>(
    "SELECT * FROM mcp_proposals WHERE id = $1 LIMIT 1",
    [id],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : null;
}

export async function getProposalForOwner(id: string, ownerUserId: string, connectionId?: string): Promise<StoredProposal | null> {
  const connectionClause = connectionId ? " AND connection_id = $3" : "";
  const result = await getPool().query<ProposalDbRow>(
    `SELECT * FROM mcp_proposals WHERE id = $1 AND owner_user_id = $2${connectionClause} LIMIT 1`,
    connectionId ? [id, ownerUserId, connectionId] : [id, ownerUserId],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : null;
}

export interface ApproveProposalResult {
  proposal: StoredProposal;
  operation: StoredOperation | null;
  created: boolean;
}

/**
 * Approval is the only place where an active proposal becomes executable. The
 * proposal lock and operation insert share one transaction, so a process
 * crash after COMMIT leaves a recoverable queued operation.
 */
export async function approveProposal(input: {
  proposalId: string;
  ownerUserId: string;
  idempotencyKey: string;
  requestId: string;
}): Promise<ApproveProposalResult | null> {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const proposalResult = await client.query<ProposalDbRow>(
      "SELECT * FROM mcp_proposals WHERE id = $1 AND owner_user_id = $2 FOR UPDATE",
      [input.proposalId, input.ownerUserId],
    );
    const row = proposalResult.rows[0];
    if (!row) {
      await client.query("ROLLBACK");
      return null;
    }

    const existingOperation = await client.query<OperationDbRow>(
      "SELECT * FROM mcp_operations WHERE proposal_id = $1 FOR UPDATE",
      [input.proposalId],
    );
    if (existingOperation.rows[0]) {
      await client.query("COMMIT");
      return { proposal: mapProposal(row), operation: mapOperation(existingOperation.rows[0]), created: false };
    }

    const expiresAt = new Date(row.expires_at);
    if (row.state !== "active" || expiresAt.getTime() <= Date.now()) {
      if (row.state === "active" && expiresAt.getTime() <= Date.now()) {
        await client.query(
          "UPDATE mcp_proposals SET state = 'expired', terminal_at = NOW(), updated_at = NOW() WHERE id = $1",
          [input.proposalId],
        );
      }
      await client.query("COMMIT");
      const refreshed = await getProposalById(input.proposalId);
      return refreshed ? { proposal: refreshed, operation: null, created: false } : null;
    }

    const updated = await client.query<ProposalDbRow>(
      `UPDATE mcp_proposals
       SET state = 'queued', approval_idempotency_key = $3, approved_by_user_id = $2,
           approved_at = NOW(), updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [input.proposalId, input.ownerUserId, input.idempotencyKey],
    );
    const operation = await client.query<OperationDbRow>(
      `INSERT INTO mcp_operations
         (id, proposal_id, owner_user_id, state, idempotency_key, request_id)
       VALUES ($1,$2,$3,'queued',$4,$5)
       ON CONFLICT (proposal_id) DO UPDATE
         SET updated_at = mcp_operations.updated_at
       RETURNING *`,
      [`mcpo_${randomUUID().replaceAll("-", "")}`, input.proposalId, input.ownerUserId, input.idempotencyKey, input.requestId],
    );
    await client.query("COMMIT");
    const op = operation.rows[0];
    if (!op) throw new Error("Operation insert did not return a row");
    return { proposal: mapProposal(updated.rows[0]), operation: mapOperation(op), created: true };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function rejectProposal(input: {
  proposalId: string;
  ownerUserId: string;
  reason: string;
}): Promise<StoredProposal | null> {
  const result = await getPool().query<ProposalDbRow>(
    `UPDATE mcp_proposals
     SET state = CASE WHEN state = 'active' THEN 'rejected' ELSE state END,
         rejection_reason = CASE WHEN state = 'active' THEN $3 ELSE rejection_reason END,
         terminal_at = CASE WHEN state = 'active' THEN NOW() ELSE terminal_at END,
         updated_at = NOW()
     WHERE id = $1 AND owner_user_id = $2
     RETURNING *`,
    [input.proposalId, input.ownerUserId, input.reason],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : null;
}

export async function invalidateProposal(input: {
  proposalId: string;
  ownerUserId: string;
  reason: string;
}): Promise<StoredProposal | null> {
  const result = await getPool().query<ProposalDbRow>(
    `UPDATE mcp_proposals
     SET state = CASE WHEN state = 'active' THEN 'invalidated' ELSE state END,
         failure_code = CASE WHEN state = 'active' THEN $3 ELSE failure_code END,
         terminal_at = CASE WHEN state = 'active' THEN NOW() ELSE terminal_at END,
         updated_at = NOW()
     WHERE id = $1 AND owner_user_id = $2
     RETURNING *`,
    [input.proposalId, input.ownerUserId, input.reason],
  );
  return result.rows[0] ? mapProposal(result.rows[0]) : null;
}

export async function getOperationForOwner(id: string, ownerUserId: string, connectionId?: string): Promise<StoredOperation | null> {
  const connectionClause = connectionId ? " AND p.connection_id = $3" : "";
  const result = await getPool().query<OperationDbRow>(
    `SELECT o.* FROM mcp_operations o JOIN mcp_proposals p ON p.id = o.proposal_id WHERE o.id = $1 AND o.owner_user_id = $2${connectionClause} LIMIT 1`,
    connectionId ? [id, ownerUserId, connectionId] : [id, ownerUserId],
  );
  return result.rows[0] ? mapOperation(result.rows[0]) : null;
}

/** A poll must see the proposal state and any corresponding receipt from one snapshot. */
export async function getProposalSnapshot(proposalId: string, ownerUserId: string, connectionId?: string) {
  const connectionClause = connectionId ? " AND p.connection_id = $3" : "";
  const result = await getPool().query<ProposalDbRow & { operation: OperationDbRow | null }>(
    `SELECT p.*, row_to_json(o) AS operation
     FROM mcp_proposals p LEFT JOIN mcp_operations o
       ON o.proposal_id = p.id AND o.owner_user_id = p.owner_user_id
     WHERE p.id = $1 AND p.owner_user_id = $2${connectionClause} LIMIT 1`,
    connectionId ? [proposalId, ownerUserId, connectionId] : [proposalId, ownerUserId],
  );
  const row = result.rows[0];
  return row ? { proposal: mapProposal(row), operation: row.operation ? mapOperation(row.operation) : null } : null;
}

export async function claimQueuedOperation(input: { operationId: string; leaseSeconds: number }): Promise<StoredOperation | null> {
  const result = await getPool().query<OperationDbRow>(
    `UPDATE mcp_operations
     SET state = 'dispatching', attempt = attempt + 1, lease_id = $2,
         lease_expires_at = NOW() + ($3 || ' seconds')::interval, updated_at = NOW()
     WHERE id = $1 AND state = 'queued'
     RETURNING *`,
    [input.operationId, randomUUID(), Math.max(1, Math.min(input.leaseSeconds, 900))],
  );
  return result.rows[0] ? mapOperation(result.rows[0]) : null;
}

export async function markDispatchStarted(
  operationId: string, leaseId: string, issuerId?: string, sessionId?: string, memory = config.standalone,
): Promise<StoredOperation | null> {
  const guard = `AND dispatch_started_at IS NULL AND lease_expires_at > clock_timestamp()
    AND EXISTS (SELECT 1 FROM mcp_proposals p WHERE p.id=mcp_operations.proposal_id
      AND p.payload_storage='${memory ? "memory" : "hosted"}' AND p.state='queued' AND p.expires_at > clock_timestamp()
      AND p.owner_user_id=mcp_operations.owner_user_id AND p.approved_by_user_id=p.owner_user_id
      AND ${liveProposalIssuer("$3")}
      ${memory ? `AND EXISTS (SELECT 1 FROM "session" s WHERE s.id=$4
        AND s."userId"=p.owner_user_id AND s."expiresAt" > clock_timestamp() FOR SHARE)` : ""}
      AND EXISTS (${liveProposalConnection} FOR SHARE OF c,m))`;
  const result = await getPool().query<OperationDbRow>(
    `UPDATE mcp_operations SET dispatch_started_at = NOW(), updated_at = NOW()
     WHERE id = $1 AND state = 'dispatching' AND lease_id = $2 ${guard} RETURNING *`,
    [operationId, leaseId, issuerId ?? null, ...(memory ? [sessionId ?? null] : [])],
  );
  return result.rows[0] ? mapOperation(result.rows[0]) : null;
}

export async function completeOperation(input: {
  operationId: string;
  leaseId: string;
  state: "succeeded" | "failed" | "reconciliation_required";
  receipt?: Record<string, unknown> | null;
  publishedManagementId?: string | null;
  failureCode?: string | null;
}): Promise<StoredOperation | null> {
  const result = await getPool().query<OperationDbRow>(
    `WITH locked AS (
       SELECT p.id FROM mcp_proposals p JOIN mcp_operations o ON o.proposal_id=p.id
       WHERE o.id=$1 FOR UPDATE OF p
     ), completed AS (
       UPDATE mcp_operations
     SET state = $3, receipt = $4, failure_code = $5, resolved_at = CASE WHEN $3 IN ('succeeded','failed') THEN NOW() ELSE resolved_at END,
         lease_expires_at = NULL, updated_at = NOW()
     WHERE id = $1 AND lease_id = $2 AND state = 'dispatching' AND proposal_id IN (SELECT id FROM locked)
     RETURNING *
     ), resolved AS (
       UPDATE mcp_proposals p SET state = $3,
         terminal_at = CASE WHEN $3 IN ('succeeded','failed') THEN NOW() ELSE terminal_at END,
         review_management_id = CASE WHEN $3='succeeded' THEN coalesce(p.review_management_id,$6)
           ELSE p.review_management_id END,
         failure_code = $5, updated_at = NOW()
       FROM completed o WHERE p.id = o.proposal_id
     ) SELECT * FROM completed`,
    [input.operationId, input.leaseId, input.state, input.receipt ?? null, input.failureCode ?? null,
      input.publishedManagementId ?? null],
  );
  return result.rows[0] ? mapOperation(result.rows[0]) : null;
}

export async function recoverQueuedOperations(): Promise<number> {
  const result = await getPool().query(
    `UPDATE mcp_operations SET state = 'queued', lease_id = NULL, lease_expires_at = NULL, updated_at = NOW()
     WHERE state = 'dispatching' AND dispatch_started_at IS NULL
       AND lease_expires_at IS NOT NULL AND lease_expires_at < NOW()`,
  );
  return result.rowCount ?? 0;
}

export async function listQueuedOperations(limit = 20): Promise<StoredOperation[]> {
  const result = await getPool().query<OperationDbRow>(
    "SELECT * FROM mcp_operations WHERE state = 'queued' ORDER BY created_at ASC LIMIT $1",
    [Math.max(1, Math.min(limit, 100))],
  );
  return result.rows.map(mapOperation);
}

export async function quarantineUnknownOperations(): Promise<number> {
  const result = await getPool().query(
    `UPDATE mcp_operations SET state = 'reconciliation_required', failure_code = COALESCE(failure_code, 'DISPATCH_OUTCOME_UNKNOWN'),
         lease_id = NULL, lease_expires_at = NULL, updated_at = NOW()
     WHERE state = 'dispatching' AND dispatch_started_at IS NOT NULL
       AND (lease_expires_at IS NULL OR lease_expires_at <= NOW())`,
  );
  await getPool().query(
    `UPDATE mcp_proposals SET state = 'reconciliation_required', failure_code = COALESCE(failure_code, 'DISPATCH_OUTCOME_UNKNOWN'), updated_at = NOW()
     WHERE id IN (SELECT proposal_id FROM mcp_operations WHERE state = 'reconciliation_required')`,
  );
  return result.rowCount ?? 0;
}

export async function cleanupMcpProposals(): Promise<{ expired: number; payloadsPurged: number; receiptsPurged: number }> {
  const pool = getPool();
  const expired = await pool.query(
    `UPDATE mcp_proposals SET state = 'expired', terminal_at = NOW(), updated_at = NOW()
     WHERE state = 'active' AND expires_at <= NOW()`,
  );
  const purged = await pool.query(
    `UPDATE mcp_proposals SET encrypted_payload = NULL, updated_at = NOW()
     WHERE state IN ('succeeded','rejected','expired','invalidated','failed')
       AND terminal_at <= NOW() - INTERVAL '24 hours' AND encrypted_payload IS NOT NULL`,
  );
  const receipts = await pool.query(
    `DELETE FROM mcp_operations WHERE state IN ('succeeded','failed','cancelled')
       AND resolved_at <= NOW() - INTERVAL '90 days'`,
  );
  return { expired: expired.rowCount ?? 0, payloadsPurged: purged.rowCount ?? 0, receiptsPurged: receipts.rowCount ?? 0 };
}

export async function invalidateProposalsForBinding(input: {
  connectionId?: string;
  workspaceId?: string;
  reason: string;
}): Promise<number> {
  if (!input.connectionId && !input.workspaceId) return 0;
  const predicate = input.connectionId ? "connection_id = $1" : "workspace_id = $1";
  const result = await getPool().query(
    `UPDATE mcp_proposals SET state = CASE WHEN state IN ('active','queued') THEN 'invalidated' ELSE state END,
       failure_code = $2, terminal_at = CASE WHEN state IN ('active','queued') THEN NOW() ELSE terminal_at END, updated_at = NOW()
     WHERE ${predicate} AND state IN ('active','queued')`,
    [input.connectionId ?? input.workspaceId, input.reason],
  );
  await getPool().query(
    `UPDATE mcp_operations SET state = 'cancelled', failure_code = $2, resolved_at = NOW(), updated_at = NOW()
     WHERE state = 'queued' AND proposal_id IN (SELECT id FROM mcp_proposals WHERE ${predicate})`,
    [input.connectionId ?? input.workspaceId, input.reason],
  );
  return result.rowCount ?? 0;
}

interface ProposalDbRow extends QueryResultRow {
  id: string;
  owner_user_id: string;
  connection_id: string;
  workspace_id: string;
  repository_id: string;
  branch: string;
  config_revision: string;
  base_head_sha: string;
  action_type: string;
  schema_version: string;
  state: string;
  payload_digest: string;
  integrity_digest: string;
  payload_storage: "hosted" | "memory";
  encrypted_payload: string | null;
  encryption_key_version: string;
  approval_idempotency_key: string | null;
  approved_by_user_id: string | null;
  approved_at: Date | string | null;
  rejection_reason: string | null;
  failure_code: string | null;
  expires_at: Date | string;
  terminal_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface OperationDbRow extends QueryResultRow {
  id: string;
  proposal_id: string;
  owner_user_id: string;
  state: string;
  idempotency_key: string;
  request_id: string | null;
  attempt: number;
  lease_id: string | null;
  lease_expires_at: Date | string | null;
  dispatch_started_at: Date | string | null;
  receipt: Record<string, unknown> | null;
  failure_code: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  resolved_at: Date | string | null;
}

function date(value: Date | string | null): Date | null {
  return value === null ? null : value instanceof Date ? value : new Date(value);
}

function mapProposal(row: ProposalDbRow): StoredProposal {
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    connectionId: row.connection_id,
    workspaceId: row.workspace_id,
    repositoryId: row.repository_id,
    branch: row.branch,
    configRevision: row.config_revision,
    baseHeadSha: row.base_head_sha,
    actionType: row.action_type,
    schemaVersion: row.schema_version,
    state: row.state as ProposalState,
    payloadDigest: row.payload_digest,
    integrityDigest: row.integrity_digest,
    payloadStorage: row.payload_storage,
    encryptedPayload: row.encrypted_payload,
    encryptionKeyVersion: row.encryption_key_version,
    approvalIdempotencyKey: row.approval_idempotency_key,
    approvedByUserId: row.approved_by_user_id,
    approvedAt: date(row.approved_at),
    rejectionReason: row.rejection_reason,
    failureCode: row.failure_code,
    expiresAt: date(row.expires_at)!,
    terminalAt: date(row.terminal_at),
    createdAt: date(row.created_at)!,
    updatedAt: date(row.updated_at)!,
  };
}

function mapOperation(row: OperationDbRow): StoredOperation {
  return {
    id: row.id,
    proposalId: row.proposal_id,
    ownerUserId: row.owner_user_id,
    state: row.state as OperationState,
    idempotencyKey: row.idempotency_key,
    requestId: row.request_id,
    attempt: row.attempt,
    leaseId: row.lease_id,
    leaseExpiresAt: date(row.lease_expires_at),
    dispatchStartedAt: date(row.dispatch_started_at),
    receipt: row.receipt,
    failureCode: row.failure_code,
    createdAt: date(row.created_at)!,
    updatedAt: date(row.updated_at)!,
    resolvedAt: date(row.resolved_at),
  };
}
