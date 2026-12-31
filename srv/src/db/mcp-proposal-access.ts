import { config } from "../config.js";
import { pendingBodies } from "../lib/standalone-proposal-memory.js";
import { getPool } from "./pool.js";
import type { ApprovalScope } from "./approval-inbox.js";

// The composite connection FK pins workspace, owner, source, branch and layout.
// Check the membership role as well. It can change without breaking that FK.
export const liveProposalConnection = `
  SELECT 1 FROM mcp_connections c
  JOIN workspace_members m ON m.workspace_id=c.workspace_id AND m.user_id=c.user_id
  WHERE c.id=p.connection_id AND c.status='active' AND c.revoked_at IS NULL
    AND c.user_id=p.owner_user_id AND c.workspace_id=p.workspace_id AND m.role='owner'
    AND ${config.standalone ? "c.standalone_source_id" : "c.repository_id"}=p.repository_id AND c.branch=p.branch
    AND c.config_revision=p.config_revision`;

// Use the original credential, including its revocation state. The nonsecret
// identifier is bound inside the sealed proposal and never sent to Core.
export function liveProposalIssuer(param: "$3" | "$4" | "$17" | "p.issuer"): string {
  // Only issuance and dispatch take locks. Inbox projections use the same
  // credential checks without blocking concurrent decisions or revocations.
  const lock = param === "p.issuer" ? "" : " FOR SHARE";
  if (!config.standalone) {
    // OAuth uses a server-generated tuple of non-secret client metadata.
    return `CASE WHEN left(${param}::text,1)='{' THEN EXISTS (
      SELECT 1 FROM "oauthClient" client
      JOIN "oauthClientResource" r ON r."clientId"=client."clientId"
      JOIN mcp_connections c ON c.resource=r."resourceId"
      WHERE c.id=p.connection_id AND client."userId"=p.owner_user_id AND client.disabled IS NOT TRUE
        AND client."clientId"=(${param}::text::jsonb->>'clientId')
        AND CASE WHEN client.metadata->>'token_generation' IS NOT NULL
          THEN client.metadata->>'token_generation'=(${param}::text::jsonb->>'generation')
          ELSE (${param}::text::jsonb->>'issuedAt')::bigint>=COALESCE((client.metadata->>'tokens_valid_after')::bigint,0)
        END${lock && lock + " OF client,r"}
    ) ELSE EXISTS (
      SELECT 1 FROM mcp_developer_tokens t WHERE t.id=${param} AND t.connection_id=p.connection_id
        AND t.revoked_at IS NULL AND t.expires_at>clock_timestamp()
        AND t.scopes @> ARRAY['ledger:read','ledger:propose']${lock}
    ) END`;
  }
  return `EXISTS (SELECT 1 FROM mcp_developer_tokens t
    WHERE t.id=${param} AND t.connection_id=p.connection_id AND t.revoked_at IS NULL
      AND t.expires_at > clock_timestamp() AND t.scopes=ARRAY['ledger:read','ledger:propose']${lock})`;
}

export async function hasLiveProposalAccess(
  id: string, ownerId: string, state: "active" | "queued", issuerId: string | undefined,
): Promise<boolean> {
  if (!issuerId) return false;
  const result = await getPool().query(
    `SELECT 1 FROM mcp_proposals p WHERE id=$1 AND owner_user_id=$2
       AND state=$3 AND expires_at > clock_timestamp() AND EXISTS (${liveProposalConnection})
       AND ${liveProposalIssuer("$4")}`,
    [id, ownerId, state, issuerId],
  );
  return result.rowCount === 1;
}

// A read-only receipt outlives the grant that authorized its preview.
// Check the original grant and connection without loading the sealed payload.
export async function sharesReviewGrant(id: string, scope: ApprovalScope): Promise<boolean> {
  if (!scope.managementId) return false;
  const result = await getPool().query(
    `SELECT 1 FROM (
       SELECT id, owner_user_id, workspace_id, repository_id, branch, config_revision,
         connection_id, CASE WHEN payload_storage='memory' THEN $8::text ELSE review_issuer END AS issuer
       FROM mcp_proposals WHERE id=$1 AND owner_user_id=$2 AND workspace_id=$3
         AND repository_id=$4 AND branch=$5 AND config_revision=$6 AND review_management_id=$7
     ) p WHERE p.issuer IS NOT NULL AND EXISTS (${liveProposalConnection})
       AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id=p.workspace_id
         AND w.management_enabled AND w.management_version=$7)
       AND ${liveProposalIssuer("p.issuer")}`,
    [id, scope.userId, scope.workspaceId, scope.repositoryId, scope.branch, scope.revision, scope.managementId,
      pendingBodies.reviewIssuer(id) ?? null],
  );
  return result.rowCount === 1;
}
