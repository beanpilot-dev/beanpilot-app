import { randomUUID } from "node:crypto";
import { constants, open, stat } from "node:fs/promises";
import { config } from "../config.js";
import { modelBindingId, providerDestination, providers, resolvePersonalModel } from "../services/model-catalog.js";
import { modelRuntimeReady, modelScope, modelTargetId, selectionState, selectModel } from "../services/model-policy.js";
import { ModelError, personalCredential, savePersonal, verifyPersonal } from "../services/personal-vault.js";
import { authenticateStandaloneOwner } from "./standalone.js";

// Catalog IDs can themselves look like domains. Never infer that a host
// and an identically named preset have the same credential destination.
export function importProvider(value: string) {
  if (value.startsWith("host:")) {
    return providers.find(p => p.provider.startsWith("compatible-") && p.domain === value.slice(5))?.provider;
  }
  if (value.includes(".") && !value.startsWith("id:")) return;
  const id = value.replace(/^id:/, "");
  return providers.find(p => p.provider === id)?.provider;
}

// Only the one-off Compose command mounts this file. Keep the provider
// credential out of environment variables, argument lists and diagnostics.
async function providerKey() {
  const file = await open("/run/provider.key", constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    const sealing = await stat(process.env.BEANPILOT_MODEL_KEY_FILE!);
    if (!info.isFile() || ![0o400, 0o600].includes(info.mode & 0o777)
      || info.size < 1 || info.size > 1026 || (info.dev === sealing.dev && info.ino === sealing.ino)) return;
    const bytes = await file.readFile();
    try { return bytes.toString("utf8").replace(/\r?\n$/, ""); }
    finally { bytes.fill(0); }
  } finally { await file.close(); }
}

export async function importStandaloneModel(input: unknown, replace: boolean) {
  const owner = await authenticateStandaloneOwner(input);
  if (!owner) return { ok: false, code: "invalid_credentials" };
  if (!config.personalModels) return { ok: false, code: "personal_models_disabled" };
  const provider = importProvider(process.env.BEANPILOT_MODEL_PROVIDER ?? "");
  const model = process.env.BEANPILOT_MODEL_ID;
  const setDefault = process.env.BEANPILOT_MODEL_SET_DEFAULT ?? "0";
  const target = provider && model && resolvePersonalModel({ provider, model });
  if (!target || !["0", "1"].includes(setDefault)) return { ok: false, code: "invalid_model_settings" };

  try {
    const scope = await modelScope(owner.userId);
    if (!scope.binding || scope.bindingId !== modelBindingId(owner.binding)
      || scope.workspaceId !== owner.workspace.id) throw new ModelError("model_conflict");
    const { response } = await selectionState(scope);
    if (!!response.personal !== replace) {
      return { ok: false, code: replace ? "no_credential_to_replace" : "credential_exists" };
    }
    if (!await modelRuntimeReady(target)) throw new ModelError("model_unavailable");
    const value = personalCredential.safeParse({
      provider: target.provider, model: target.model, key: await providerKey().catch(() => undefined),
    });
    if (!value.success) return { ok: false, code: "invalid_provider_key_file" };

    // The local owner command owns a single verification session. The proof
    // is bound to the exact key, recipient, previous version and owner.
    const session = randomUUID();
    const verified = await verifyPersonal(scope, session, {
      ...value.data, recipient_id: providerDestination(target).recipientId,
    }, randomUUID());
    const version = await savePersonal(scope, session, {
      ...value.data, ...verified, version: response.personal?.version ?? null,
    });
    if (setDefault === "0") return { ok: true, code: "credential_saved" };
    // A concurrent edit must never turn another credential into the default.
    const id = modelTargetId({ ...target, source: "personal", credential_version: version });
    try {
      await selectModel(scope, "", { id, revision: response.revision }, "change");
      return { ok: true, code: "new_chat_default_set" };
    } catch { return { ok: false, code: "credential_saved_default_not_set" }; }
  } catch (error) {
    return { ok: false, code: error instanceof ModelError ? error.code : "model_import_failed" };
  }
}
