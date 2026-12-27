import { createHash } from "node:crypto";
import { config } from "../config.js";
import { resolveHostedMcpTarget } from "./mcp-connections.js";
import { getConversation } from "../db/conversations.js";
import { choiceInput, modelScope, selectionState } from "./model-policy.js";
import { ownerGuideStatus, type OwnerGuideStatus } from "./ledger-guide.js";
import { ModelError } from "./personal-vault.js";

export interface ChatGuide {
  status: OwnerGuideStatus;
  recipient: string;
  context?: { head_sha: string; branch: string; digest?: string };
}
export function guideConflict(): never { throw new ModelError("model_guide_conflict"); }

export function bindingFingerprint(status: Omit<OwnerGuideStatus, "guide" | "head_sha">): string {
  return createHash("sha256").update(JSON.stringify([
    status.workspaceId, status.repositoryId, status.branch, status.configRevision,
  ])).digest("hex");
}

async function current(userId: string, conversationId?: string) {
  if (config.demo || !config.ledgerRuntimeSecret) return null;
  const scope = await modelScope(userId);
  if (conversationId) {
    const conversation = await getConversation(conversationId);
    if (!conversation || conversation.user_id !== userId || conversation.workspace_id !== scope.workspaceId
      || conversation.account_whitelist?.length) return null;
  }
  const { guideCapable, response } = await selectionState(scope, conversationId, true);
  const target = response.selected;
  if (response.publication_pending || !guideCapable || !target?.available || !target.domain) return null;
  return { scope, target, revision: response.revision };
}

// Opening a tab or picking a model must not trigger a Git checkout. Only
// advertise support here. Read the bound snapshot when the user actually sends.
export async function guidePanel(userId: string, requestId: string, conversationId?: string) {
  const value = await current(userId, conversationId);
  const unsupported = { version: 3, state: "unsupported" };
  if (!value) return unsupported;
  const { workspaceId, binding: deployment } = value.scope;
  const hosted = deployment ? null : await resolveHostedMcpTarget(userId,
    { workspaceId, requestId }).catch(() => null);
  if (!deployment && !hosted) return unsupported;
  const binding = bindingFingerprint(deployment ? {
    workspaceId, repositoryId: deployment.source_id, branch: deployment.branch,
    configRevision: deployment.config_version,
  } : {
    workspaceId, repositoryId: hosted!.linked.repository.id,
    branch: hosted!.linked.repository.default_branch || "main", configRevision: hosted!.revision,
  });
  const { target } = value;
  return { version: 3, state: "available", binding, domain: target.domain, model: target.model,
    choice: { id: target.id, revision: value.revision } };
}

export async function chatGuide(userId: string, requestId: string, choice: unknown,
  binding: unknown, conversationId?: string): Promise<ChatGuide | undefined> {
  const value = await current(userId, conversationId);
  if (!value) guideConflict();
  const { scope, target, revision } = value;
  const selected = choiceInput.safeParse(choice);
  if (!selected.success || selected.data.id !== target.id || selected.data.revision !== revision) guideConflict();
  const status = await ownerGuideStatus(userId, requestId, false, true);
  if (!status || status.workspaceId !== scope.workspaceId || binding !== bindingFingerprint(status)) guideConflict();
  // Malformed or oversized memory must never block ordinary bookkeeping.
  // Keep the binding for the pre-dispatch checks even when Core gets no text.
  if (!status.guide || status.guide.state === "rejected") return { status, recipient: target.id };
  return { status, recipient: target.id,
    context: { head_sha: status.head_sha, branch: status.branch, digest: status.guide.digest } };
}

export async function ownerDocument(userId: string, requestId: string) {
  const scope = await modelScope(userId);
  const status = await ownerGuideStatus(userId, requestId, true);
  if (!status || status.workspaceId !== scope.workspaceId || !status.guide) return { state: "unsupported" };
  return { state: status.guide.state, editable: status.editable === true, text: status.guide.text, head_sha: status.head_sha,
    binding: bindingFingerprint(status) };
}
