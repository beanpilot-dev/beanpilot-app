import { createHash } from "node:crypto";
import { z } from "zod";
import { config } from "../config.js";
import { getPool } from "../db/pool.js";
import { getConversation } from "../db/conversations.js";
import { modelScope, selectionState, type Scope } from "./model-policy.js";
import { ownerGuideStatus, type OwnerGuideStatus } from "./ledger-guide.js";
import { ModelError } from "./personal-vault.js";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const conversationKey = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const version = { binding: hash, model_id: hash, digest: hash };
const consent = z.strictObject({ ...version, mode: z.enum(["session", "always"]) });
export const preferences = z.discriminatedUnion("mode", [
  z.strictObject({ ...version, conversation_id: conversationKey.optional(), mode: z.literal("always") }),
  z.strictObject({ ...version, conversation_id: conversationKey.optional(), mode: z.literal("off") })
    .partial({ binding: true, model_id: true, digest: true }),
]);

export interface ChatGuide {
  status: OwnerGuideStatus;
  recipient: string;
  choice: { id: string; revision: string };
  context: { head_sha: string; branch: string; digest?: string };
  persistent: boolean;
}
type Owner = Pick<Scope, "userId" | "workspaceId">;
export function guideConflict(): never { throw new ModelError("model_guide_conflict"); }

export function bindingFingerprint(status: Omit<OwnerGuideStatus, "guide" | "head_sha">): string {
  return createHash("sha256").update(JSON.stringify([
    status.workspaceId, status.repositoryId, status.branch, status.configRevision,
  ])).digest("hex");
}

export async function forgetPermission(owner: Owner): Promise<void> {
  await getPool().query("DELETE FROM ledger_guide_consents WHERE workspace_id=$1 AND user_id=$2",
    [owner.workspaceId, owner.userId]);
}

// Reserve an intent before doing asynchronous recipient or Git checks. A later
// off, model switch or credential change invalidates this exact revision.
// Empty fields do not authorize any digest. Never hold a DB lock across I/O.
export async function startPermission(owner: Owner): Promise<string> {
  const result = await getPool().query<{ revision: string }>(
    `INSERT INTO ledger_guide_consents (workspace_id,user_id,binding,model_id,digest)
     VALUES ($1,$2,'','','') ON CONFLICT (workspace_id,user_id)
     DO UPDATE SET revision=excluded.revision RETURNING revision`,
    [owner.workspaceId, owner.userId]);
  return result.rows[0].revision;
}

export async function finishPermission(owner: Owner, revision: string,
  grant?: { binding: string; model_id: string; digest: string }): Promise<boolean> {
  const args = [owner.workspaceId, owner.userId, revision];
  const where = "WHERE workspace_id=$1 AND user_id=$2 AND revision=$3";
  const result = grant
    ? await getPool().query(
      "UPDATE ledger_guide_consents SET binding=$4,model_id=$5,digest=$6,revision=gen_random_uuid() " + where,
      [...args, grant.binding, grant.model_id, grant.digest])
    : await getPool().query("DELETE FROM ledger_guide_consents " + where, args);
  return Boolean(result.rowCount);
}

export async function remembered(owner: Owner, binding: string, model: string, digest: string) {
  const result = await getPool().query(
    `SELECT 1 FROM ledger_guide_consents WHERE workspace_id=$1 AND user_id=$2 AND binding=$3
     AND model_id=$4 AND digest=$5`, [owner.workspaceId, owner.userId, binding, model, digest]);
  return Boolean(result.rowCount);
}

async function current(userId: string, requestId: string, conversationId?: string) {
  if (config.demo || !config.ledgerRuntimeSecret) return null;
  const scope = await modelScope(userId);
  if (conversationId) {
    const conversation = await getConversation(conversationId);
    if (!conversation || conversation.user_id !== userId || conversation.workspace_id !== scope.workspaceId
      || conversation.account_whitelist?.length) return null;
  }
  const { guideCapable, response } = await selectionState(scope, conversationId, true);
  const target = response.selected;
  if (!guideCapable || !target?.available || !target.domain) return null;
  const status = await ownerGuideStatus(userId, requestId);
  if (!status?.guide || status.workspaceId !== scope.workspaceId) return null;
  const binding = bindingFingerprint(status);
  const { state, digest } = status.guide;
  return { scope, status, revision: response.revision, panel: {
    state, digest, binding, model_id: target.id, domain: target.domain, model: target.model,
    remembered: !!digest && await remembered(scope, binding, target.id, digest),
  } };
}

export async function guidePanel(userId: string, requestId: string, conversationId?: string) {
  const value = await current(userId, requestId, conversationId);
  return value?.panel ?? { state: "unsupported", remembered: false };
}

function matches(panel: { digest?: string; model_id: string; binding: string },
  allowed: { digest: string; model_id: string; binding: string }) {
  return panel.digest === allowed.digest && panel.model_id === allowed.model_id && panel.binding === allowed.binding;
}

export async function updateGuideConsent(userId: string, requestId: string, input: z.infer<typeof preferences>) {
  const owner = await modelScope(userId);
  if (input.mode === "off") return forgetPermission(owner);
  const revision = await startPermission(owner);
  const value = await current(userId, requestId, input.conversation_id);
  if (!value || !matches(value.panel, input)) guideConflict();
  if (value.scope.workspaceId !== owner.workspaceId ||
    !await finishPermission(owner, revision, input)) guideConflict();
}

// Never infer permission on behalf of an old client. A remembered grant still
// needs the version displayed by this client and the live server-side row.
export async function authorizeGuide(userId: string, requestId: string, raw: unknown,
  conversationId?: string): Promise<ChatGuide> {
  const value = await current(userId, requestId, conversationId);
  if (!value || value.panel.state === "rejected") guideConflict();
  const { status, revision, panel } = value;
  const allowed = consent.optional().safeParse(raw);
  if (!allowed.success || (allowed.data && !matches(panel, allowed.data))) guideConflict();
  const persistent = allowed.data?.mode === "always";
  if (persistent && !panel.remembered) guideConflict();
  return { status, recipient: panel.model_id, choice: { id: panel.model_id, revision },
    context: { head_sha: status.head_sha, branch: status.branch, ...(allowed.data && { digest: allowed.data.digest }) }, persistent };
}
