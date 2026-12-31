import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  approveProposal,
  claimQueuedOperation,
  completeOperation,
  getOperationForOwner,
  getProposalSnapshot,
  getProposalForOwner,
  getProposalById,
  invalidateProposal,
  insertProposal,
  listQueuedOperations,
  markDispatchStarted,
  recoverQueuedOperations,
  quarantineUnknownOperations,
  cleanupMcpProposals,
  rejectProposal,
  type StoredOperation,
  type StoredProposal,
} from "../db/mcp-proposals.js";
import { approvedVersion, runtimeLedger } from "./ledger-access.js";
import { reviewStats } from "./approval-preview.js";
import { resolveMcpConnectionForUser, inspectStandaloneMcpConnection, hostedConnectionAccess, resolveHostedMcpTarget } from "./mcp-connections.js";
import { publishLedger, publicationFailure } from "./ledger-publication.js";
import { getStandaloneOwner } from "../db/standalone.js";
import { invalidateExecutionToken } from "./github.js";
import { config } from "../config.js";
import { prepareGuide, guideChangeSchema, guideReviewSchema } from "./ledger-guide.js";
import { ProposalMemory, pendingBodies, STANDALONE_TTL_MS } from "../lib/standalone-proposal-memory.js";
import { hasLiveProposalAccess, sharesReviewGrant } from "../db/mcp-proposal-access.js";
import { replacedMcpBase } from "../db/approval-inbox.js";
import { currentScope } from "./approval-scope.js";
import { retireStandaloneProposal, sweepStandaloneProposals } from "../db/standalone-proposals.js";
import { recordWorkspaceActivity } from "../db/workspace-activity.js";

// Only a short-lived sealed copy can support reversal. Never rebuild a
// previous rule from the browser, logs, or the database.
const reversible = new ProposalMemory();
const ENVELOPE_VERSION = 1;
const DEFAULT_ACTIVE_TTL_MS = 30 * 60 * 1000;
const MAX_ACTIVE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_REVIEW_BYTES = 256 * 1024;
const MAX_ACTION_BYTES = 256 * 1024;

export type ProposalErrorCode =
  | "PROPOSAL_CAPACITY"
  | "PREVIEW_REQUIRED"
  | "PROPOSAL_NOT_FOUND"
  | "PROPOSAL_EXPIRED"
  | "PROPOSAL_ALREADY_RESOLVED"
  | "PROPOSAL_INTEGRITY_FAILED"
  | "PROPOSAL_UNSUPPORTED_VERSION"
  | "PROPOSAL_REVOKED"
  | "PROPOSAL_NOT_CLAIMABLE"
  | "OPERATION_NOT_FOUND"
  | "OPERATION_RECONCILIATION_REQUIRED"
  | "RUNTIME_UNAVAILABLE"
  | "INVALID_PROPOSAL";

export class McpProposalError extends Error {
  readonly statusCode: number;
  readonly code: ProposalErrorCode;

  constructor(code: ProposalErrorCode, message: string, statusCode = 409) {
    super(message);
    this.name = "McpProposalError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface ProposalEnvelope {
  // A non-secret developer-token ID or an OAuth client generation. Never
  // exposed through the review DTO, a receipt or the private Git request.
  issuer_id?: string;
  envelope_version: number;
  proposal_id: string;
  owner_user_id: string;
  connection_id: string;
  workspace_id: string;
  repository_id: string;
  branch: string;
  config_revision: string;
  base_head_sha: string;
  action_type: string;
  schema_version: string;
  payload_digest: string;
  created_at: string;
  expires_at: string;
  canonical_action: Record<string, unknown>;
  exact_review: Record<string, unknown>;
}

export interface ProposalReviewDto {
  id: string;
  status: StoredProposal["state"];
  action_type: string;
  schema_version: string;
  digest: string;
  review_revision?: string | null;
  review: Record<string, unknown> | null;
  target: {
    repository_id: string;
    branch: string;
    base_head_sha: string;
    config_revision: string;
  };
  failure_code: string | null;
  created_at: string;
  expires_at: string;
  approval_url: string;
  operation: OperationDto | null;
}

export interface OperationDto {
  id: string;
  proposal_id: string;
  status: StoredOperation["state"];
  receipt: Record<string, unknown> | null;
  failure_code: string | null;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
}

export interface RuntimeDispatchInput {
  operationId: string;
  proposalId: string;
  envelope: ProposalEnvelope;
  approval: { ownerUserId: string; approvedAt: string; requestId: string };
}

export type RuntimeDispatchResult =
  | { outcome: "succeeded"; receipt: Record<string, unknown> }
  | { outcome: "failed"; code: string }
  | { outcome: "unknown"; code?: string };

export interface ProposalLifecycleOptions {
  prepareReview?: (envelope: ProposalEnvelope) => Promise<void>;
  dispatch?: (input: RuntimeDispatchInput) => Promise<RuntimeDispatchResult>;
  verifyBinding?: BindingVerifier;
  verifyReceipt?: (row: StoredProposal) => Promise<void>;
  now?: () => Date;
  encryptionKey?: Buffer;
  encryptionKeyVersion?: string;
  sharedSecret?: Buffer;
}

export interface PrepareProposalInput {
  issuerId?: string;
  ownerUserId: string;
  connectionId: string;
  workspaceId: string;
  repositoryId: string;
  branch: string;
  configRevision: string;
  baseHeadSha: string;
  actionType: string;
  schemaVersion: string;
  canonicalAction: Record<string, unknown>;
  exactReview: Record<string, unknown>;
  expiresAt?: Date;
  id?: string;
}

export interface BindingVerifier {
  (envelope: ProposalEnvelope, requestId: string): Promise<void>;
}

export class ProposalLifecycleService {
  private readonly prepareReview?: ProposalLifecycleOptions["prepareReview"];
  private readonly dispatch?: ProposalLifecycleOptions["dispatch"];
  private readonly verifyBinding?: BindingVerifier;
  private readonly verifyReceipt?: ProposalLifecycleOptions["verifyReceipt"];
  private readonly now: () => Date;
  private readonly encryptionKey: Buffer;
  private readonly encryptionKeyVersion: string;

  constructor(options: ProposalLifecycleOptions = {}) {
    this.prepareReview = options.prepareReview;
    this.verifyReceipt = options.verifyReceipt;
    this.dispatch = options.dispatch;
    this.verifyBinding = options.verifyBinding;
    this.now = options.now ?? (() => new Date());
    this.encryptionKey = config.standalone ? pendingBodies.key : options.encryptionKey ?? proposalEncryptionKey();
    this.encryptionKeyVersion = config.standalone ? "process" : options.encryptionKeyVersion ?? process.env.MCP_PROPOSAL_ENCRYPTION_KEY_VERSION ?? "v1";
    if (this.encryptionKey.length !== 32) {
      throw new Error("MCP proposal encryption key must be exactly 32 bytes");
    }
  }

  async prepare(input: PrepareProposalInput): Promise<{ proposal: ProposalReviewDto; approvalUrl: string }> {
    validateObject(input.canonicalAction, MAX_ACTION_BYTES, "canonical action");
    validateObject(input.exactReview, MAX_REVIEW_BYTES, "proposal review");
    const createdAt = this.now();
    const expiresAt = input.expiresAt ?? new Date(createdAt.getTime() + DEFAULT_ACTIVE_TTL_MS);
    const memory = config.standalone || input.actionType === "guide_change";
    const ttl = memory ? STANDALONE_TTL_MS : MAX_ACTIVE_TTL_MS;
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt <= createdAt || expiresAt.getTime() > createdAt.getTime() + ttl) {
      throw new McpProposalError("INVALID_PROPOSAL", "Proposal expiry is outside the supported window", 400);
    }
    if (memory && (input.id !== undefined || !["change_set", "guide_change"].includes(input.actionType)
      || input.schemaVersion !== "ledger.v1" || !/^[a-f0-9]{40}$/.test(input.baseHeadSha))) {
      throw new McpProposalError("INVALID_PROPOSAL", "Invalid standalone proposal metadata", 400);
    }
    if (!input.issuerId) throw new McpProposalError("PROPOSAL_REVOKED", "Missing proposal credential");
    const proposalId = input.id ?? `mcpp_${randomBytes(16).toString("hex")}`;
    const payloadDigest = sha256(canonicalJson(input.canonicalAction, true));
    const envelopeWithoutIntegrity: Omit<ProposalEnvelope, "proposal_id"> = {
      envelope_version: ENVELOPE_VERSION,
      issuer_id: input.issuerId,
      owner_user_id: input.ownerUserId,
      connection_id: input.connectionId,
      workspace_id: input.workspaceId,
      repository_id: input.repositoryId,
      branch: input.branch,
      config_revision: input.configRevision,
      base_head_sha: input.baseHeadSha,
      action_type: input.actionType,
      schema_version: input.schemaVersion,
      payload_digest: payloadDigest,
      created_at: createdAt.toISOString(),
      expires_at: expiresAt.toISOString(),
      canonical_action: input.canonicalAction,
      exact_review: input.exactReview,
    };
    const envelope: ProposalEnvelope = { ...envelopeWithoutIntegrity, proposal_id: proposalId };
    const integrityDigest = sha256(canonicalJson(envelope));
    const encryptedPayload = sealEnvelope(envelope, memory ? pendingBodies.key : this.encryptionKey);
    const stats = reviewStats(input.actionType, input.exactReview.operations);
    if (memory) {
      if (!pendingBodies.reserve(proposalId, encryptedPayload, expiresAt.getTime(), input.issuerId, stats)) {
        throw new McpProposalError("PROPOSAL_CAPACITY", "Pending review capacity exhausted", 503);
      }
    }
    const row = await insertProposal({
      id: proposalId,
      issuerId: input.issuerId,
      reviewManagementId: approvedVersion(input.canonicalAction),
      reviewStats: stats,
      ownerUserId: input.ownerUserId,
      connectionId: input.connectionId,
      workspaceId: input.workspaceId,
      repositoryId: input.repositoryId,
      branch: input.branch,
      configRevision: input.configRevision,
      baseHeadSha: input.baseHeadSha,
      actionType: input.actionType,
      schemaVersion: input.schemaVersion,
      payloadDigest,
      integrityDigest,
      encryptedPayload: memory ? null : encryptedPayload,
      encryptionKeyVersion: memory ? "process" : this.encryptionKeyVersion,
      expiresAt,
    }).catch(() => {
      if (memory) pendingBodies.drop(proposalId);
      throw new McpProposalError("PROPOSAL_REVOKED", "Proposal could not be bound");
    });
    // Only return the review paired with the sealed action. The caller may
    // have mutated its input while the database write was pending.
    const snapshot = await this.loadReview(row);
    if (!snapshot) throw new McpProposalError("PREVIEW_REQUIRED", "Prepare a new preview");
    return {
      proposal: this.toDto(row, snapshot.exact_review),
      approvalUrl: approvalUrl(proposalId),
    };
  }

  async get(ownerUserId: string, proposalId: string, connectionId?: string,
    browser?: { requestId: string; sessionId: string },
  ): Promise<ProposalReviewDto> {
    // A receipt lookup can block. Read the review and its live authorization
    // last so no decrypted body waits on further database calls.
    const snapshot = await getProposalSnapshot(proposalId, ownerUserId, connectionId);
    if (!snapshot) throw new McpProposalError("PROPOSAL_NOT_FOUND", "Proposal not found", 404);
    const result = (row: StoredProposal, operation: StoredOperation | null) => {
      // The inbox and the direct browser link must agree even between
      // maintenance ticks. Reading status never claims or requeues a write.
      if (browser && operation?.dispatchStartedAt
        && (operation.state === "dispatching" || operation.state === "queued")
        && (!operation.leaseExpiresAt || operation.leaseExpiresAt <= this.now())) {
        const unknown = { state: "reconciliation_required" as const, failureCode: "DISPATCH_OUTCOME_UNKNOWN" };
        return this.toDto({ ...row, ...unknown }, null, { ...operation, ...unknown, receipt: null });
      }
      return this.toDto(row, null, operation);
    };
    const { proposal: row, operation } = snapshot;
    if (row.state === "active" && row.expiresAt <= this.now()) {
      if (row.payloadStorage === "memory") await retireStandaloneProposal(row.id, "PROPOSAL_EXPIRED");
      throw new McpProposalError("PROPOSAL_EXPIRED", "Proposal has expired", 410);
    }
    // A terminal receipt belongs to the original read identity. Never return
    // an old encrypted diff after dismissal, publication or authorization loss.
    if (row.state !== "active") {
      await this.verifyReceipt?.(row);
      return result(row, operation);
    }
    let review = await this.loadReview(row);
    if (review && this.verifyBinding) {
      await this.verifyBinding(review, browser?.requestId ?? proposalId);
      if (config.standalone && browser) await verifyOwnerSession(ownerUserId, browser.sessionId);
      // The selected-item preflight may overlap expiry, revocation or a
      // concurrent decision in another browser. Never return the old body.
      if (!await hasLiveProposalAccess(row.id, ownerUserId, "active", review.issuer_id)) review = null;
      if (row.payloadStorage === "memory" && !pendingBodies.issuer(row.id)) review = null;
    }
    if (!review) {
      const current = await getProposalSnapshot(proposalId, ownerUserId, connectionId);
      if (current && current.proposal.state !== "active") {
        await this.verifyReceipt?.(current.proposal);
        return result(current.proposal, current.operation);
      }
      throw new McpProposalError("PREVIEW_REQUIRED", "Prepare a new preview", 410);
    }
    const dto = this.toDto(row, review.exact_review, operation);
    // The verified envelope supplies the original grant. Do not delay the
    // return of an authorized preview for a second, independent lookup.
    if (browser) dto.review_revision = reviewRevision(row.id, approvedVersion(review.canonical_action));
    return dto;
  }

  /** Read-only best effort: loading a review cannot claim or execute its action. */
  async warmReview(ownerUserId: string, proposalId: string): Promise<void> {
    if (!this.prepareReview) return;
    const row = await getProposalForOwner(proposalId, ownerUserId);
    if (!row || row.state !== "active" || row.expiresAt <= this.now()) return;
    const envelope = await this.loadReview(row);
    if (envelope) await this.prepareReview(envelope);
  }

  async approve(input: {
    ownerUserId: string;
    proposalId: string;
    idempotencyKey: string;
    requestId: string;
    sessionId?: string;
    verifyBinding?: BindingVerifier;
  }): Promise<{ proposal: ProposalReviewDto; operation: OperationDto }> {
    const normalizedKey = idempotencyKey(input.idempotencyKey);
    if (config.standalone && !input.sessionId) {
      throw new McpProposalError("PROPOSAL_REVOKED", "Owner session required", 403);
    }
    const existing = await getProposalForOwner(input.proposalId, input.ownerUserId);
    if (!existing) throw new McpProposalError("PROPOSAL_NOT_FOUND", "Proposal not found", 404);
    const memory = existing.payloadStorage === "memory";
    if (memory && !input.sessionId) throw new McpProposalError("PROPOSAL_REVOKED", "Owner session required", 403);
    if (existing.state !== "active") await this.verifyReceipt?.(existing);
    const preview = existing.state === "active" ? await this.loadReview(existing) : null;
    if (preview) {
      const verifyBinding = input.verifyBinding ?? this.verifyBinding;
      if (verifyBinding) {
        try {
          await verifyBinding(preview, input.requestId);
        } catch (error) {
          if (error instanceof McpProposalError && error.code === "PROPOSAL_REVOKED") {
            if (memory) pendingBodies.drop(existing.id);
            await invalidateProposal({ proposalId: existing.id, ownerUserId: input.ownerUserId, reason: "PROPOSAL_REVOKED" });
          }
          throw error;
        }
      }
    }
    // The runtime check may have overlapped a sign-out. Do not claim a
    // proposal from an expired session. SQL checks it again at dispatch.
    if (config.standalone) await verifyOwnerSession(input.ownerUserId, input.sessionId);
    const approved = await approveProposal({
      proposalId: input.proposalId,
      ownerUserId: input.ownerUserId,
      idempotencyKey: memory ? sha256(normalizedKey) : normalizedKey,
      requestId: memory ? sha256(input.requestId) : input.requestId,
    });
    if (!approved) throw new McpProposalError("PROPOSAL_NOT_FOUND", "Proposal not found", 404);
    if (!approved.operation) {
      if (memory) pendingBodies.drop(existing.id);
      if (approved.proposal.state === "expired") throw new McpProposalError("PROPOSAL_EXPIRED", "Proposal has expired", 410);
      throw new McpProposalError("PROPOSAL_ALREADY_RESOLVED", "Proposal is no longer awaiting approval");
    }
    // A repeated confirmation may read the operation after the body is gone.
    // Only the transaction that created it can claim an executable envelope.
    if (approved.created) {
      try {
        const envelope = await this.loadReview(approved.proposal, true);
        if (!envelope) throw new McpProposalError("PREVIEW_REQUIRED", "Prepare a new preview");
        await this.dispatchOperation(approved.operation, approved.proposal, envelope, input);
      } catch (error) {
        // A dispatch marker means the outcome is deliberately observable via
        // operation_get; never turn that state into a client retry signal.
        if (!(error instanceof McpProposalError) || error.code !== "OPERATION_RECONCILIATION_REQUIRED") throw error;
      } finally {
        if (memory) pendingBodies.drop(existing.id);
      }
    }
    const current = await getProposalSnapshot(input.proposalId, input.ownerUserId);
    if (!current?.operation) throw new McpProposalError("OPERATION_NOT_FOUND", "Operation not found", 500);
    const { operation } = current;
    await this.verifyReceipt?.(current.proposal);
    return {
      proposal: this.toDto(current.proposal, null, operation),
      operation: toOperationDto(operation),
    };
  }

  async undo(ownerUserId: string, proposalId: string, requestId: string, sessionId: string) {
    const snapshot = await getProposalSnapshot(proposalId, ownerUserId);
    const commit = snapshot?.operation?.receipt?.commit_sha;
    const body = reversible.read(proposalId);
    const issuerId = reversible.issuer(proposalId);
    if (!snapshot || snapshot.proposal.actionType !== "guide_change" || snapshot.operation?.state !== "succeeded"
      || typeof commit !== "string" || !body || !issuerId) {
      throw new McpProposalError("PREVIEW_REQUIRED", "No reversible memory change is available");
    }
    const row = snapshot.proposal;
    const original = this.decryptAndVerify({ ...row, encryptedPayload: body });
    const parsed = guideReviewSchema.safeParse(original.exact_review.guide);
    if (!parsed.success || parsed.data.deleted) throw new McpProposalError("PREVIEW_REQUIRED", "Review the original change");
    const { action, before, after } = parsed.data;
    const inverse = guideChangeSchema.parse({
      expected_head_sha: commit, action: action === "replace" ? "replace" : action === "add" ? "remove" : "add",
      ...(before && { after: before }), ...(after && { before: after }),
    });
    if (config.standalone) await verifyOwnerSession(ownerUserId, sessionId);
    const hosted = config.standalone ? undefined : await resolveMcpConnectionForUser(row.connectionId, ownerUserId, { accessMode: "read" });
    if (hosted === null || (hosted && (hosted.repositoryId !== row.repositoryId || hosted.workspaceId !== row.workspaceId
      || hosted.branch !== row.branch || hosted.configRevision !== row.configRevision))) {
      throw new McpProposalError("PROPOSAL_REVOKED", "Connection is no longer available");
    }
    const managementId = approvedVersion(original.canonical_action);
    if (!managementId || (hosted && hosted.managementId !== managementId)) {
      throw new McpProposalError("PROPOSAL_REVOKED", "Write authorization changed");
    }
    if (config.standalone) await verifyStandaloneTarget(row.connectionId, ownerUserId, row.workspaceId,
      row.repositoryId, row.branch, row.configRevision, requestId, managementId);
    const preview = await prepareGuide(ownerUserId, requestId, {
      workspaceId: row.workspaceId, repositoryId: row.repositoryId, branch: row.branch,
      configRevision: row.configRevision, managementId, hosted,
    }, inverse).catch(() => null);
    if (!preview || !reversible.read(proposalId)) throw new McpProposalError("PREVIEW_REQUIRED", "Refresh the ledger and prepare a new change");
    if (config.standalone) await verifyOwnerSession(ownerUserId, sessionId);
    const result = await this.prepare({
      ...preview, ownerUserId, issuerId, connectionId: row.connectionId, actionType: "guide_change", schemaVersion: "ledger.v1",
      expiresAt: new Date(Math.min(row.expiresAt.getTime(), preview.expiresAt.getTime())),
    });
    reversible.drop(proposalId);
    return result;
  }

  async reject(ownerUserId: string, proposalId: string): Promise<ProposalReviewDto> {
    if (this.verifyBinding) await this.get(ownerUserId, proposalId);
    const row = await rejectProposal({ proposalId, ownerUserId, reason: "USER_REJECTED" });
    if (!row) throw new McpProposalError("PROPOSAL_NOT_FOUND", "Proposal not found", 404);
    if (row.payloadStorage === "memory" && row.state === "rejected") {
      pendingBodies.rememberDecision(row.id);
      pendingBodies.drop(row.id);
    }
    return this.get(ownerUserId, proposalId);
  }

  async operation(ownerUserId: string, operationId: string, connectionId?: string): Promise<OperationDto> {
    const row = await getOperationForOwner(operationId, ownerUserId, connectionId);
    if (!row) throw new McpProposalError("OPERATION_NOT_FOUND", "Operation not found", 404);
    if (this.verifyReceipt) {
      const proposal = await getProposalForOwner(row.proposalId, ownerUserId, connectionId);
      if (!proposal) throw new McpProposalError("OPERATION_NOT_FOUND", "Operation not found", 404);
      await this.verifyReceipt(proposal);
    }
    return toOperationDto(row);
  }

  /** Restart-safe worker slice. Queued work is the only state safe to dispatch
   * after a process restart; operations with a dispatch marker stay quarantined
   * for explicit publication reconciliation. */
  async recoverQueued(limit = 20): Promise<{ recovered: number; attempted: number }> {
    if (config.standalone) return { recovered: await sweepStandaloneProposals(), attempted: 0 };
    await recoverQueuedOperations();
    await quarantineUnknownOperations();
    const queued = await listQueuedOperations(limit);
    let attempted = 0;
    for (const operation of queued) {
      const proposal = await getProposalById(operation.proposalId);
      if (!proposal || proposal.ownerUserId !== operation.ownerUserId || !proposal.encryptedPayload) continue;
      try {
        const envelope = this.decryptAndVerify(proposal);
        attempted += 1;
        await this.dispatchOperation(operation, proposal, envelope, {
          ownerUserId: operation.ownerUserId,
          requestId: operation.requestId ?? `recovery:${operation.id}`,
        });
      } catch {
        // The operation state records whether publication is retryable or
        // ambiguous; maintenance must continue processing other tenants.
      }
    }
    return { recovered: queued.length, attempted };
  }

  private async dispatchOperation(
    operation: StoredOperation,
    proposal: StoredProposal,
    envelope: ProposalEnvelope,
    approval: { ownerUserId: string; requestId: string; sessionId?: string },
  ): Promise<void> {
    const claimed = await claimQueuedOperation({ operationId: operation.id, leaseSeconds: 120 });
    if (!claimed) {
      const current = await getOperationForOwner(operation.id, approval.ownerUserId);
      if (current?.state === "reconciliation_required") {
        throw new McpProposalError("OPERATION_RECONCILIATION_REQUIRED", "Operation requires reconciliation");
      }
      return;
    }
    if (!this.dispatch) {
      await completeOperation({ operationId: claimed.id, leaseId: claimed.leaseId!, state: "failed", failureCode: "RUNTIME_UNAVAILABLE" });
      throw new McpProposalError("RUNTIME_UNAVAILABLE", "Ledger runtime is unavailable", 503);
    }
    const memory = proposal.payloadStorage === "memory";
    if (memory && !pendingBodies.read(proposal.id)) {
      await retireStandaloneProposal(proposal.id, "PREVIEW_REQUIRED");
      throw new McpProposalError("PREVIEW_REQUIRED", "Prepare a new preview");
    }
    const started = await markDispatchStarted(claimed.id, claimed.leaseId!,
      envelope.issuer_id, approval.sessionId, memory);
    if (!started) {
      if (memory) await retireStandaloneProposal(proposal.id, "PROPOSAL_REVOKED");
      else await completeOperation({ operationId: claimed.id, leaseId: claimed.leaseId!,
        state: "failed", failureCode: "PROPOSAL_REVOKED" });
      throw new McpProposalError("PROPOSAL_REVOKED", "Proposal access is no longer available");
    }
    // Marking can wait on another transaction. Re-check synchronously at the
    // handoff, even when the proposal was live at the start of the SQL call.
    if (memory && (!pendingBodies.read(proposal.id) || proposal.expiresAt <= this.now())) {
      await completeOperation({ operationId: claimed.id, leaseId: claimed.leaseId!,
        state: "reconciliation_required", failureCode: "DISPATCH_OUTCOME_UNKNOWN" });
      throw new McpProposalError("OPERATION_RECONCILIATION_REQUIRED", "Review expired during handoff");
    }
    try {
      const result = await this.dispatch({
        operationId: claimed.id,
        proposalId: proposal.id,
        envelope,
        approval: { ownerUserId: approval.ownerUserId, approvedAt: proposal.approvedAt?.toISOString() ?? this.now().toISOString(), requestId: approval.requestId },
      });
      if (result.outcome === "succeeded") {
        const receipt = memory ? standaloneReceipt(result.receipt) : safeReceipt(result.receipt);
        const completed = await completeOperation({
          operationId: claimed.id, leaseId: claimed.leaseId!, state: "succeeded", receipt,
          // Legacy previews did not project the original grant until the
          // sealed envelope was opened and verified for this publication.
          publishedManagementId: approvedVersion(envelope.canonical_action),
        });
        if (!completed) return;
        if (memory) pendingBodies.rememberDecision(proposal.id);
        if (proposal.actionType === "guide_change") {
          const body = pendingBodies.read(proposal.id);
          const issuer = pendingBodies.issuer(proposal.id);
          const guide = guideReviewSchema.safeParse(envelope.exact_review.guide);
          if (body && issuer && guide.success && !guide.data.deleted) {
            reversible.reserve(proposal.id, body, proposal.expiresAt.getTime(), issuer);
          }
        }
        const persistedReceipt = completed.receipt ?? {};
        const commitSha = typeof persistedReceipt.commit_sha === "string" ? persistedReceipt.commit_sha : null;
        if (config.standalone || persistedReceipt.status !== "published") return;
        try {
          await recordWorkspaceActivity({
            eventKey: `publication.mcp:${claimed.id}`,
            userId: proposal.ownerUserId,
            workspaceId: proposal.workspaceId,
            type: "publication",
            outcome: "published",
            requestId: approval.requestId,
            referenceId: proposal.id,
            revision: commitSha && /^[a-f0-9]{40}$/i.test(commitSha) ? commitSha : null,
          });
        } catch {
          // The publication outcome is already durable; activity is best-effort.
        }
      } else if (result.outcome === "failed") {
        await completeOperation({ operationId: claimed.id, leaseId: claimed.leaseId!, state: "failed",
          failureCode: memory ? publicationFailure(result.code) ?? "RUNTIME_FAILED" : safeCode(result.code) });
      } else {
        await completeOperation({ operationId: claimed.id, leaseId: claimed.leaseId!, state: "reconciliation_required", failureCode: memory ? "DISPATCH_OUTCOME_UNKNOWN" : safeCode(result.code ?? "DISPATCH_OUTCOME_UNKNOWN") });
      }
    } catch {
      await completeOperation({ operationId: claimed.id, leaseId: claimed.leaseId!, state: "reconciliation_required", failureCode: "DISPATCH_OUTCOME_UNKNOWN" });
      throw new McpProposalError("OPERATION_RECONCILIATION_REQUIRED", "Publication outcome requires reconciliation", 502);
    }
  }

  private async loadReview(row: StoredProposal, dispatch = false): Promise<ProposalEnvelope | null> {
    if (!config.standalone && row.actionType !== "guide_change") {
      if (row.payloadStorage !== "hosted" || !row.encryptedPayload) return null;
      const envelope = this.decryptAndVerify(row);
      // A dispatch checks the issuer under lock when acquiring the handoff
      // marker. An older encrypted envelope without an issuer fails closed.
      if (!dispatch && !await hasLiveProposalAccess(row.id, row.ownerUserId, "active", envelope.issuer_id)) {
        const current = await getProposalById(row.id);
        if (current?.state !== row.state) return null;
        await invalidateProposal({ proposalId: row.id, ownerUserId: row.ownerUserId, reason: "PROPOSAL_REVOKED" });
        throw new McpProposalError("PROPOSAL_REVOKED", "Proposal credential is no longer available");
      }
      return envelope;
    }
    if (row.payloadStorage !== "memory" || row.encryptedPayload !== null) {
      throw new McpProposalError("PROPOSAL_INTEGRITY_FAILED", "Unexpected proposal storage");
    }
    if (row.state !== (dispatch ? "queued" : "active")) return null;
    if (row.expiresAt <= this.now()) {
      await retireStandaloneProposal(row.id, "PROPOSAL_EXPIRED");
      throw new McpProposalError("PROPOSAL_EXPIRED", "Proposal has expired", 410);
    }
    if (!await hasLiveProposalAccess(row.id, row.ownerUserId, dispatch ? "queued" : "active", pendingBodies.issuer(row.id))) {
      // Another request may already have queued or resolved the operation.
      const current = await getProposalById(row.id);
      if (current?.state !== row.state) return null;
      await retireStandaloneProposal(row.id, "PROPOSAL_REVOKED");
      throw new McpProposalError("PROPOSAL_REVOKED", "Connection is no longer available");
    }
    const body = pendingBodies.read(row.id);
    if (!body) {
      await retireStandaloneProposal(row.id, "PREVIEW_REQUIRED");
      throw new McpProposalError("PREVIEW_REQUIRED", "Prepare a new preview", 410);
    }
    return this.decryptAndVerify({ ...row, encryptedPayload: body });
  }

  private decryptAndVerify(row: StoredProposal): ProposalEnvelope {
    if (!row.encryptedPayload) throw new McpProposalError("PROPOSAL_INTEGRITY_FAILED", "Proposal payload is no longer available");
    let envelope: ProposalEnvelope;
    try {
      envelope = openEnvelope(row.encryptedPayload, row.payloadStorage === "memory" ? pendingBodies.key : this.encryptionKey);
    } catch {
      throw new McpProposalError("PROPOSAL_INTEGRITY_FAILED", "Proposal integrity verification failed");
    }
    if (envelope.envelope_version !== ENVELOPE_VERSION) throw new McpProposalError("PROPOSAL_UNSUPPORTED_VERSION", "Proposal version is not supported");
    const expectedIntegrity = sha256(canonicalJson(envelope));
    if (!safeEqual(expectedIntegrity, row.integrityDigest)
      || envelope.proposal_id !== row.id
      || envelope.owner_user_id !== row.ownerUserId
      || envelope.connection_id !== row.connectionId
      || envelope.workspace_id !== row.workspaceId
      || envelope.repository_id !== row.repositoryId
      || envelope.branch !== row.branch
      || envelope.config_revision !== row.configRevision
      || envelope.base_head_sha !== row.baseHeadSha
      || envelope.action_type !== row.actionType
      || envelope.schema_version !== row.schemaVersion
      || envelope.payload_digest !== row.payloadDigest) {
      throw new McpProposalError("PROPOSAL_INTEGRITY_FAILED", "Proposal integrity verification failed");
    }
    if (new Date(envelope.expires_at).getTime() !== row.expiresAt.getTime()) throw new McpProposalError("PROPOSAL_INTEGRITY_FAILED", "Proposal expiry binding failed");
    return envelope;
  }

  private toDto(row: StoredProposal, review: Record<string, unknown> | null, operation?: StoredOperation | null): ProposalReviewDto {
    return {
      id: row.id,
      status: row.state,
      action_type: row.actionType,
      schema_version: row.schemaVersion,
      digest: row.payloadDigest,
      review,
      target: {
        repository_id: row.repositoryId,
        branch: row.branch,
        base_head_sha: row.baseHeadSha,
        config_revision: row.configRevision,
      },
      failure_code: row.failureCode,
      created_at: row.createdAt.toISOString(),
      expires_at: row.expiresAt.toISOString(),
      approval_url: approvalUrl(row.id),
      operation: operation ? toOperationDto(operation) : null,
    };
  }
}

// A browser may compare this with its own in-memory preview. It grants no
// access and never participates in the external protocol or signed payload.
function reviewRevision(id: string, managementId: string | null) {
  return managementId ? createHash("sha256").update(JSON.stringify([id, managementId])).digest("hex") : null;
}

export async function receiptReviewRevision(userId: string, sessionId: string, id: string) {
  const scope = await currentScope(userId, { id: sessionId, userId });
  if (!scope || !await sharesReviewGrant(id, scope)) return null;
  return reviewRevision(id, scope.managementId);
}

async function verifyOwnerSession(userId: string, id?: string): Promise<void> {
  if (!id || !await getStandaloneOwner({ session: { id, userId } })) {
    throw new McpProposalError("PROPOSAL_REVOKED", "Owner session is no longer available", 403);
  }
}

async function verifyStandaloneTarget(
  connectionId: string, ownerId: string, workspaceId: string, sourceId: string, branch: string,
  configVersion: string, requestId: string, expectedGrant?: string | null,
): Promise<void> {
  const resolved = await inspectStandaloneMcpConnection(connectionId, ownerId, requestId);
  if (!resolved || resolved.status === "binding_changed" || (resolved.status === "ready" && expectedGrant !== undefined
    && (!resolved.managementId || resolved.managementId !== expectedGrant))) {
    throw new McpProposalError("PROPOSAL_REVOKED", "The bound ledger is no longer available");
  }
  // An unavailable runtime cannot authorize publication. Keep the existing
  // review until expiry so a temporary outage does not look like revocation.
  if (resolved.status !== "ready" || !resolved.proposals) {
    throw new McpProposalError("RUNTIME_UNAVAILABLE", "Ledger review is unavailable", 503);
  }
  if (resolved.workspaceId !== workspaceId || resolved.binding.source_id !== sourceId
    || resolved.binding.branch !== branch || resolved.binding.config_version !== configVersion) {
    throw new McpProposalError("PROPOSAL_REVOKED", "Ledger configuration has changed");
  }
}

async function verifyReceipt(row: StoredProposal) {
  if (config.standalone) {
    const owner = await getStandaloneOwner();
    if (owner?.userId === row.ownerUserId && owner.workspace.id === row.workspaceId
      && owner.binding.source_id === row.repositoryId && owner.binding.config_version === row.configRevision
      && owner.binding.branch === row.branch) return;
  } else {
    const current = await resolveHostedMcpTarget(row.ownerUserId, {
      workspaceId: row.workspaceId, repositoryId: row.repositoryId,
    });
    if (current && current.revision === row.configRevision) {
      if (current.defaultBranch === row.branch) return;
      const pinned = await hostedConnectionAccess(row.connectionId, row.ownerUserId);
      if (pinned?.connection.branch === row.branch && pinned.workspace.id === row.workspaceId
        && pinned.revision === row.configRevision && pinned.linked.repository.id === row.repositoryId) return;
    }
  }
  throw new McpProposalError("PROPOSAL_REVOKED", "Ledger configuration has changed");
}

// Keep the legacy approval URL independent of the inbox and its pagination.
// Only a confirmed publication that replaced this exact base is a conflict.
async function verifyCurrentBase(envelope: ProposalEnvelope) {
  const scope = await currentScope(envelope.owner_user_id);
  if (!scope?.managementId || scope.managementId !== approvedVersion(envelope.canonical_action)
    || scope.workspaceId !== envelope.workspace_id || scope.repositoryId !== envelope.repository_id
    || scope.branch !== envelope.branch || scope.revision !== envelope.config_revision) {
    throw new McpProposalError("PROPOSAL_REVOKED", "Ledger configuration has changed");
  }
  if (await replacedMcpBase(scope, envelope.proposal_id)) {
    throw new McpProposalError("PREVIEW_REQUIRED", "The base revision changed. Prepare a new preview");
  }
}

/** Production wiring for the browser/MCP lifecycle. Tests may inject a fake
 * dispatcher, but hosted approval always resolves the live connection again
 * and talks to the private runtime over its dedicated shared secret. */
export function createMcpProposalLifecycleService(): ProposalLifecycleService {
  if (config.standalone) return new ProposalLifecycleService({
    verifyReceipt,
    verifyBinding: async (env, requestId) => {
      await verifyStandaloneTarget(env.connection_id, env.owner_user_id, env.workspace_id,
        env.repository_id, env.branch, env.config_revision, requestId, approvedVersion(env.canonical_action));
      await verifyCurrentBase(env);
    },
    dispatch: publishLedger,
  });
  return new ProposalLifecycleService({
    verifyReceipt,
    verifyBinding: async (envelope) => {
      const current = await hostedConnectionAccess(envelope.connection_id, envelope.owner_user_id);
      if (!current?.ledger.management_id || current.ledger.management_id !== approvedVersion(envelope.canonical_action)
        || current.workspace.id !== envelope.workspace_id || current.linked.repository.id !== envelope.repository_id
        || current.connection.branch !== envelope.branch || current.revision !== envelope.config_revision) {
        throw new McpProposalError("PROPOSAL_REVOKED", "Repository configuration no longer matches this proposal", 409);
      }
      await verifyCurrentBase(envelope);
    },
    prepareReview: prepareProposalReview,
    dispatch: dispatchToPrivateRuntime,
  });
}

const reviewPreparations = new Map<string, { started: number; running: boolean }>();
async function prepareProposalReview(envelope: ProposalEnvelope): Promise<void> {
  if (!config.ledgerRuntimeSecret) return;
  const previous = reviewPreparations.get(envelope.proposal_id);
  if (previous && (previous.running || Date.now() - previous.started < 30_000)) return;
  if (reviewPreparations.size >= 128) {
    for (const [key, value] of reviewPreparations) if (!value.running) reviewPreparations.delete(key);
    if (reviewPreparations.size >= 128) return;
  }
  const state = { started: Date.now(), running: true };
  reviewPreparations.set(envelope.proposal_id, state);
  try {
    const resolved = await resolveMcpConnectionForUser(envelope.connection_id, envelope.owner_user_id, { accessMode: "read" });
    if (!resolved || !resolved.managementId || resolved.managementId !== approvedVersion(envelope.canonical_action)
      || resolved.workspaceId !== envelope.workspace_id || resolved.repositoryId !== envelope.repository_id
      || resolved.branch !== envelope.branch || resolved.configRevision !== envelope.config_revision) return;
    const response = await fetch(`${config.agentCoreUrl.replace(/\/$/, "")}/ledger/v1/execute`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { "Content-Type": "application/json", "X-Agent-Core-Secret": config.ledgerRuntimeSecret },
      body: JSON.stringify({ protocol_version: "ledger.v1", execution_id: `review:${envelope.proposal_id}`,
        operation: "preflight", repo: resolved.repo, user_id: resolved.userId, branch: resolved.branch,
        ledger: runtimeLedger(resolved.ledger), arguments: {} }),
    });
    // Inspect only the boundary code; never persist or log ledger context.
    const body = await response.json().catch(() => null) as { error?: { code?: string } } | null;
    if (body?.error?.code === "REPO_AUTH_FAILED") invalidateExecutionToken(resolved.repo.token);
  } finally { state.running = false; }
}

async function dispatchToPrivateRuntime(input: RuntimeDispatchInput): Promise<RuntimeDispatchResult> {
  if (!config.ledgerRuntimeSecret) return { outcome: "failed", code: "RUNTIME_UNAVAILABLE" };
  // No Core request has started. A GitHub error here has a known outcome.
  const resolved = await resolveMcpConnectionForUser(input.envelope.connection_id, input.envelope.owner_user_id, {
    accessMode: "write", approvedVersion: approvedVersion(input.envelope.canonical_action),
  }).catch(() => null);
  if (!resolved || resolved.workspaceId !== input.envelope.workspace_id || resolved.repositoryId !== input.envelope.repository_id
    || resolved.branch !== input.envelope.branch || resolved.configRevision !== input.envelope.config_revision) {
    return { outcome: "failed", code: "PROPOSAL_REVOKED" };
  }
  // A rotation can land during GitHub health checks and token provisioning.
  const envelope = input.envelope;
  const live = await hasLiveProposalAccess(envelope.proposal_id, envelope.owner_user_id, "queued", envelope.issuer_id)
    .catch(() => false);
  if (!live) return { outcome: "failed", code: "PROPOSAL_REVOKED" };
  return publishLedger(input, resolved);
}

export function startMcpProposalMaintenance(service: ProposalLifecycleService, intervalMs = 60_000): () => void {
  const tick = async () => {
    await sweepStandaloneProposals();
    await cleanupMcpProposals();
    await service.recoverQueued();
  };
  void tick();
  const timer = setInterval(() => { void tick(); }, Math.max(10_000, intervalMs));
  timer.unref();
  return () => clearInterval(timer);
}

export function toOperationDto(operation: StoredOperation): OperationDto {
  return {
    id: operation.id,
    proposal_id: operation.proposalId,
    status: operation.state,
    receipt: operation.receipt,
    failure_code: operation.failureCode,
    created_at: operation.createdAt.toISOString(),
    updated_at: operation.updatedAt.toISOString(),
    resolved_at: operation.resolvedAt?.toISOString() ?? null,
  };
}

export function runtimeRequestSignature(body: unknown, secret = runtimeSharedSecret()): string {
  return createHmac("sha256", secret).update(canonicalJson(body)).digest("base64url");
}

export function canonicalJson(value: unknown, runtimeKeyOrder = false): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item, runtimeKeyOrder)).join(",")}]`;
  // ledger.v1 uses Python's Unicode code point order. Preserve the existing
  // locale order for previously stored hosted envelopes.
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    runtimeKeyOrder ? Buffer.compare(Buffer.from(a), Buffer.from(b)) : a.localeCompare(b));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item, runtimeKeyOrder)}`).join(",")}}`;
}

function validateObject(value: Record<string, unknown>, maxBytes: number, label: string): void {
  if (!value || Array.isArray(value) || typeof value !== "object") throw new McpProposalError("INVALID_PROPOSAL", `${label} must be an object`, 400);
  if (Buffer.byteLength(canonicalJson(value), "utf8") > maxBytes) throw new McpProposalError("INVALID_PROPOSAL", `${label} is too large`, 413);
}

function sha256(value: string): string { return `sha256:${createHash("sha256").update(value).digest("hex")}`; }

function sealEnvelope(envelope: ProposalEnvelope, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(envelope), "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map((item) => item.toString("base64url")).join(".");
}

function openEnvelope(value: string, key: Buffer): ProposalEnvelope {
  const [ivValue, tagValue, cipherValue] = value.split(".");
  if (!ivValue || !tagValue || !cipherValue) throw new Error("invalid envelope");
  const iv = Buffer.from(ivValue, "base64url");
  const tag = Buffer.from(tagValue, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(cipherValue, "base64url")), decipher.final()]).toString("utf8")) as ProposalEnvelope;
}

function proposalEncryptionKey(): Buffer {
  return decodeKey(process.env.MCP_PROPOSAL_ENCRYPTION_KEY ?? process.env.MCP_PROPOSAL_KEY, "MCP_PROPOSAL_ENCRYPTION_KEY");
}

export function hostedMcpProposalsAvailable(): boolean {
  if (config.standalone || !config.ledgerRuntimeSecret.trim()) return false;
  try {
    proposalEncryptionKey();
    return true;
  } catch {
    return false;
  }
}

function runtimeSharedSecret(): Buffer {
  return decodeKey(process.env.MCP_PROPOSAL_SHARED_SECRET ?? process.env.LEDGER_RUNTIME_SECRET, "MCP_PROPOSAL_SHARED_SECRET");
}

function decodeKey(value: string | undefined, name: string): Buffer {
  if (!value) throw new Error(`${name} is not configured`);
  const decoded = /^[0-9a-f]{64}$/i.test(value) ? Buffer.from(value, "hex") : Buffer.from(value, "base64url");
  if (decoded.length !== 32) throw new Error(`${name} must decode to 32 bytes`);
  return decoded;
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left); const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function idempotencyKey(value: string): string {
  const key = typeof value === "string" ? value.trim() : "";
  if (!/^[A-Za-z0-9_.:-]{8,180}$/.test(key)) throw new McpProposalError("INVALID_PROPOSAL", "A valid idempotency key is required", 400);
  return key;
}

function safeCode(value: string): string { return value.replace(/[^A-Z0-9_.:-]/gi, "_").slice(0, 80) || "RUNTIME_FAILED"; }

function standaloneReceipt(value: Record<string, unknown>): Record<string, unknown> {
  if (value.status !== "published" || typeof value.commit_sha !== "string" || !/^[0-9a-f]{40}$/.test(value.commit_sha)) {
    throw new McpProposalError("OPERATION_RECONCILIATION_REQUIRED", "Unverified publication receipt");
  }
  return { status: "published", commit_sha: value.commit_sha };
}

function safeReceipt(value: Record<string, unknown>): Record<string, unknown> {
  const allowed = ["commit_sha", "operation_id", "published_at", "status", "repository", "branch"];
  return Object.fromEntries(Object.entries(value).filter(([key, item]) => allowed.includes(key) && (typeof item === "string" || typeof item === "number" || typeof item === "boolean" || item === null)).slice(0, 20));
}

function approvalUrl(proposalId: string): string {
  return `${config.frontendUrl}/approve/${encodeURIComponent(proposalId)}`;
}
