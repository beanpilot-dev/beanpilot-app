import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { sql } from "drizzle-orm";
import { config } from "../config.js";
import { getDb } from "../db/drizzle.js";
import { currentHostedLedger } from "../db/hosted-ledger.js";
import { getPool } from "../db/pool.js";
import { getOwnerWorkspace } from "../db/workspaces.js";
import { getStandaloneOwner, publicationPending } from "../db/standalone.js";
import { catalog, legacyCatalog, modelBindingId, providers, resolvePersonalModel } from "./model-catalog.js";
import { ModelError, keyFileReady, personalMetadata, type ModelScope } from "./personal-vault.js";
import type { DeploymentBinding } from "./standalone-runtime.js";

export { catalog, modelBindingId };
const fullCatalog = catalog.map(t => ({ ...t, billed_by: t.provider }));
const originalCatalog = legacyCatalog.map(t => ({ ...t, billed_by: t.provider }));
export type Scope = ModelScope & { binding?: DeploymentBinding };

export async function modelScope(userId: string): Promise<Scope> {
  if (config.demo) throw new ModelError("model_unauthorized");
  if (config.standalone) {
    const owner = await getStandaloneOwner();
    if (!owner || owner.userId !== userId) throw new ModelError("model_unauthorized");
    return { userId, workspaceId: owner.workspace.id, binding: owner.binding, bindingId: modelBindingId(owner.binding) };
  }
  const workspace = await getOwnerWorkspace(userId);
  if (!workspace || workspace.storage_kind !== "github") throw new ModelError("model_unauthorized");
  return { userId, workspaceId: workspace.id, bindingId: "hosted" };
}

// An old runtime must never see a personal request, even during a rolling upgrade.
async function runtime(forGuide = false) {
  if ((!forGuide && !config.personalModels && !config.modelHistory.present) || !config.ledgerRuntimeSecret) return null;
  try {
    const response = await fetch(config.agentCoreUrl.replace(/\/$/, "") + "/agent/v1/capabilities", {
      headers: { "X-Agent-Core-Secret": config.ledgerRuntimeSecret },
      redirect: "error", signal: AbortSignal.timeout(2500),
    });
    if (!response.ok) return null;
    const value = await response.json() as {
      version: number; standalone: boolean; builtin_domain?: string; ledger_guide?: number; model_catalog?: number;
    };
    return (value.version === 1 || value.version === 0) && value.standalone === config.standalone ? value : null;
  } catch { return null; }
}

export async function modelRuntimeReady(target?: { provider: string; model: string }) {
  if (!config.personalModels || !keyFileReady()) return false;
  const capability = await runtime();
  if (capability?.version !== 1) return false;
  if (target && !resolvePersonalModel(target, capability.model_catalog === 1)) throw new ModelError("model_invalid");
  return true;
}

interface Target {
  source: "builtin" | "personal";
  provider: string;
  domain: string;
  model: string;
  credential_version: string;
}
interface Selection extends Target { revision: string }
export interface ChatSelection extends Selection, Scope {}
export const choiceInput = z.strictObject({ id: z.string().min(1).max(128), revision: z.string().min(1).max(128) });

function configuredBuiltinDomain() {
  const name = process.env.BEANPILOT_BUILTIN_DOMAIN?.toLowerCase();
  return name && /^[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]$/.test(name) ? name : "";
}

export function modelTargetId(target: Target) {
  return createHash("sha256").update(JSON.stringify([target.source, target.provider,
    target.domain, target.model, target.credential_version])).digest("hex");
}
function describe(target: Target, available: boolean) {
  const { source, provider, domain, model } = target;
  return { id: modelTargetId(target), source, provider, domain, model, available };
}

// The durable continuation already owns an active run. Resolve its pinned
// target read-only, without switching or creating a conversation selection.
export async function followupSelection(userId: string, contextId: string, choice: z.infer<typeof choiceInput>) {
  const scope = await modelScope(userId);
  const { response, targets } = await selectionState(scope, contextId, true);
  const target = targets.find(t => modelTargetId(t) === choice.id);
  if (!target || !response.selected?.available || response.selected.id !== choice.id
    || response.revision !== choice.revision || response.publication_pending) return null;
  return { ...scope, ...target, revision: choice.revision };
}
export async function selectionState(scope: Scope, conversationId = "", forGuide = false) {
  const { userId, workspaceId, bindingId } = scope;
  const [capability, metadata, saved] = await Promise.all([
    runtime(forGuide), personalMetadata(scope), getPool().query<Selection & { conversation_id: string }>(
      `SELECT * FROM model_selections WHERE workspace_id=$1 AND user_id=$2 AND binding_id=$3
       AND conversation_id IN ('',$4)`, [workspaceId, userId, bindingId, conversationId]),
  ]);
  if (conversationId && !scope.binding) {
    if (!await currentHostedLedger({ userId, workspaceId, conversationId })) throw new ModelError("model_unauthorized");
  } else if (conversationId) {
    const found = await getPool().query(
      `SELECT 1 FROM conversations WHERE id=$1 AND workspace_id=$2 AND user_id=$3
        AND standalone_binding_id IS NOT DISTINCT FROM $4::text`,
      [conversationId, workspaceId, userId, bindingId]);
    if (!found.rowCount) throw new ModelError("model_unauthorized");
  }
  const ready = Boolean(config.personalModels && capability?.version === 1 && keyFileReady());
  const targets: Target[] = [];
  const builtin: Target | null = config.standalone ? null : {
    source: "builtin", provider: "builtin", domain: capability?.builtin_domain || configuredBuiltinDomain(),
    model: config.llmModel, credential_version: "",
  };
  if (builtin && config.llmApiKey && builtin.domain) targets.push(builtin);
  const extended = ready && capability?.model_catalog === 1;
  const known = metadata && resolvePersonalModel(metadata, extended);
  const personal = metadata && { ...metadata, available: Boolean(known && metadata.available && ready) };
  if (personal?.available && known) targets.push({ ...known, source: "personal", credential_version: personal.version });
  const explicit = saved.rows.find(row => row.conversation_id === conversationId);
  const newDefault = saved.rows.find(row => !row.conversation_id) ?? (config.llmApiKey ? builtin : null);
  // A hosted conversation without a selection has only used the built-in path.
  // Never consult today's personal default to recover one.
  const current = explicit ?? (conversationId ? builtin : newDefault);
  const revision = explicit?.revision ?? "initial";
  const active = targets.find(t => current && modelTargetId(t) === modelTargetId(current));
  return {
    targets,
    // A failed capability request gives no evidence that the binding changed.
    guideCapable: capability ? capability.ledger_guide === 1 : null,
    response: {
      catalog: extended ? fullCatalog : originalCatalog,
      ...(extended && { custom_model_providers: providers }),
      personal, choices: targets.map(t => describe(t, true)), can_manage: ready,
      default_id: newDefault ? modelTargetId(newDefault) : null,
      selected: current ? describe(current, Boolean(active)) : null, revision,
      ...(scope.binding && await publicationPending(workspaceId) ? { publication_pending: true } : {}),
      sends: ["message", "history", "ledger_preflight", "tools", "title_first_message",
        ...(capability?.ledger_guide === 1 ? ["ledger_guide"] : []),
        ...(config.enableChatAttachments && !scope.binding ? ["text_attachments"] : [])],
    },
  };
}

// Clients predating model selection may only resume unconfigured built-in
// work. In particular disabling the relay never silently redirects history.
export async function chooseForChat(userId: string, contextId: string, existing: boolean, raw: unknown) {
  if (config.demo) {
    if (raw !== undefined) throw new ModelError("model_invalid");
    return;
  }
  if (raw === undefined) {
    if (config.standalone) throw new ModelError("model_unavailable");
    const result = await getPool().query(
      "SELECT source FROM model_selections WHERE user_id=$1 AND conversation_id=$2", [userId, existing ? contextId : ""]);
    if (result.rows.some(row => row.source !== "builtin")) throw new ModelError("model_conflict");
    if (!result.rowCount && (!config.personalModels || !await modelRuntimeReady())) return;
    // Older clients have never acknowledged a personal recipient.
    const scope = await modelScope(userId);
    const current = (await selectionState(scope, existing ? contextId : "")).response;
    if (current.selected?.source !== "builtin" || !current.selected.available) throw new ModelError("model_conflict");
    raw = { id: current.selected.id, revision: current.revision };
  }
  const parsed = choiceInput.safeParse(raw);
  if (!parsed.success) throw new ModelError("model_invalid");
  return selectModel(await modelScope(userId), existing ? contextId : "", parsed.data,
    existing ? "continue" : "new", existing ? undefined : contextId);
}

type Transaction = Pick<ReturnType<typeof getDb>, "execute">;
async function lockScope(tx: Transaction, scope: Scope) {
  const member = await tx.execute(sql`SELECT 1 FROM workspace_members
    WHERE user_id=${scope.userId} AND workspace_id=${scope.workspaceId} AND role='owner' FOR UPDATE`);
  if (!member.rowCount) throw new ModelError("model_unauthorized");
  if (scope.binding) {
    const row = await tx.execute<DeploymentBinding>(sql`SELECT source_id, branch, config_version FROM standalone_bindings
      WHERE owner_user_id=${scope.userId} AND workspace_id=${scope.workspaceId} FOR SHARE`);
    if (!row.rows[0] || modelBindingId(row.rows[0]) !== scope.bindingId) throw new ModelError("model_conflict");
  }
}

async function writeSelection(tx: Transaction, scope: Scope, conversation: string, target: Target) {
  const revision = randomUUID();
  await tx.execute(sql`INSERT INTO model_selections
    (workspace_id,user_id,binding_id,conversation_id,source,provider,domain,model,credential_version,revision)
    VALUES (${scope.workspaceId},${scope.userId},${scope.bindingId},${conversation},${target.source},
      ${target.provider},${target.domain},${target.model},${target.credential_version},${revision})
    ON CONFLICT (workspace_id,user_id,conversation_id) DO UPDATE SET
      source=excluded.source,provider=excluded.provider,domain=excluded.domain,model=excluded.model,
      credential_version=excluded.credential_version,revision=excluded.revision`);
  return revision;
}

// Serialize switches and first-send binding at the same owner row. No model
// call or Git operation happens inside this short transaction.
export async function selectModel(scope: Scope, conversation: string, choice: z.infer<typeof choiceInput>,
  operation: "change" | "new" | "continue", createdId?: string): Promise<ChatSelection> {
  const { response, targets } = await selectionState(scope, conversation, true);
  const target = targets.find(t => modelTargetId(t) === choice.id);
  if (!target || choice.revision !== response.revision
    || (operation !== "change" && choice.id !== response.selected?.id)) throw new ModelError("model_conflict");
  const dest = createdId ?? conversation;
  return getDb().transaction(async tx => {
    await lockScope(tx, scope);
    if (scope.binding && operation !== "change" && await publicationPending(scope.workspaceId, tx)) {
      throw new ModelError("model_conflict");
    }
    const rows = await tx.execute(sql`SELECT revision FROM model_selections
      WHERE user_id=${scope.userId} AND workspace_id=${scope.workspaceId}
      AND conversation_id=${conversation} AND binding_id=${scope.bindingId}`);
    if ((rows.rows[0]?.revision ?? "initial") !== choice.revision) throw new ModelError("model_conflict");
    // Hosted credentials belong to the owner. Each transcript independently
    // belongs to the validated source selected when the conversation began.
    const ledger = !scope.binding && dest ? await currentHostedLedger({
      userId: scope.userId, workspaceId: scope.workspaceId,
      conversationId: operation === "new" ? undefined : dest,
    }, tx) : null;
    if (!scope.binding && dest && !ledger) throw new ModelError("model_unauthorized");
    if (operation === "new") {
      if (!createdId) throw new ModelError("model_invalid");
      const created = await tx.execute(sql`INSERT INTO conversations
        (id,workspace_id,user_id,standalone_binding_id,hosted_binding_id,name)
        VALUES (${createdId},${scope.workspaceId},${scope.userId},
          ${scope.binding ? scope.bindingId : null},${ledger?.bindingId ?? null},'Untitled conversation')
        ON CONFLICT DO NOTHING`);
      if (!created.rowCount) throw new ModelError("model_conflict");
    } else if (dest) {
      const owned = await tx.execute(sql`SELECT 1 FROM conversations WHERE id=${dest}
        AND workspace_id=${scope.workspaceId} AND user_id=${scope.userId}
        AND standalone_binding_id IS NOT DISTINCT FROM ${scope.binding ? scope.bindingId : null}::text
        FOR UPDATE`);
      if (!owned.rowCount) throw new ModelError("model_unauthorized");
      const busy = await tx.execute(sql`SELECT 1 FROM agent_runs WHERE conversation_id=${dest}
        AND status IN ('queued','running')`);
      if (busy.rowCount) throw new ModelError("model_conflict");
    }
    if (target.source === "personal") {
      const cred = await tx.execute(sql`SELECT 1 FROM personal_model_credentials WHERE enabled
        AND workspace_id=${scope.workspaceId} AND user_id=${scope.userId} AND binding_id=${scope.bindingId}
        AND version=${target.credential_version} FOR SHARE`);
      if (!cred.rowCount) throw new ModelError("model_conflict");
    }
    const revision = operation === "continue" && choice.revision !== "initial"
      ? choice.revision : await writeSelection(tx, scope, dest, target);
    return { ...scope, ...target, revision };
  });
}

// Called in the same transaction that creates the live run.
export async function guardChatSelection(tx: Transaction, conversation: string, selected: ChatSelection) {
  await lockScope(tx, selected);
  if (!selected.binding && !await currentHostedLedger({
    userId: selected.userId, workspaceId: selected.workspaceId, conversationId: conversation,
  }, tx)) throw new ModelError("model_conflict");
  if (selected.binding && await publicationPending(selected.workspaceId, tx)) throw new ModelError("model_conflict");
  const row = await tx.execute(sql`SELECT 1 FROM model_selections WHERE user_id=${selected.userId}
    AND workspace_id=${selected.workspaceId} AND binding_id=${selected.bindingId}
    AND conversation_id=${conversation} AND revision=${selected.revision} FOR UPDATE`);
  if (!row.rowCount) throw new ModelError("model_conflict");
}
