import { isDeepStrictEqual } from "node:util";
import { currentHostedLedger } from "../db/hosted-ledger.js";
import { getStandaloneOwner } from "../db/standalone.js";
import { getOwnerWorkspace } from "../db/workspaces.js";
import { ledgerLayout } from "./ledger-access.js";
import { modelBindingId } from "./model-catalog.js";
import { config } from "../config.js";
import type { ApprovalScope } from "../db/approval-inbox.js";
import type { ChatReviewTarget } from "./approval-preview.js";

export type Session = { id: string; userId: string };
export type Scope = ApprovalScope & { target: ChatReviewTarget; generation: string };

// Browser discovery needs the local read identity and current management grant.
// Never acquire tokens, wake a model, fetch GitHub health or preflight a ledger.
export async function currentScope(userId: string, session?: Session): Promise<Scope | null> {
  if (config.standalone) {
    const owner = await getStandaloneOwner({ session });
    if (owner?.userId !== userId) return null;
    const { workspace, binding } = owner;
    const managementId = workspace.managementEnabled ? workspace.managementVersion : null;
    return {
      userId, workspaceId: workspace.id, hostedBindingId: null, standaloneBindingId: modelBindingId(binding),
      repositoryId: binding.source_id, branch: binding.branch, revision: binding.config_version,
      managementId, generation: workspace.managementVersion,
      target: { owner: userId, branch: binding.branch, deployment: binding, managementId },
    };
  }
  const workspace = await getOwnerWorkspace(userId);
  if (!workspace || workspace.storage_kind !== "github") return null;
  const current = await currentHostedLedger({ userId });
  if (!current || current.workspaceId !== workspace.id) return null;
  const managementId = current.ledger.management_id;
  return {
    userId, workspaceId: workspace.id, hostedBindingId: current.bindingId, standaloneBindingId: null,
    repositoryId: current.repositoryId, branch: current.branch, revision: current.readRevision,
    managementId, generation: current.managementVersion,
    target: {
      owner: userId, branch: current.branch, managementId,
      hosted: { ledger: ledgerLayout(current.ledger), url: `https://github.com/${current.repository}.git` },
    },
  };
}

export async function stillCurrent(scope: Scope, session?: Session) {
  return isDeepStrictEqual(scope, await currentScope(scope.userId, session));
}
