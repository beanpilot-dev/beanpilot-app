import { createHmac, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { CompactEncrypt, compactDecrypt } from "jose";
import { z } from "zod";
import type { PoolClient } from "pg";
import { config } from "../config.js";
import { currentHostedLedger } from "../db/hosted-ledger.js";
import { getPool } from "../db/pool.js";
import { modelBindingId, providerDestination, resolvePersonalModel } from "./model-catalog.js";

export interface ModelScope { userId: string; workspaceId: string; bindingId: string }
interface Target { provider: string; model: string }
export type PersonalSource = ModelScope & Target & { version: string };
export const personalCredential = z.strictObject({
  provider: z.string().min(1).max(64), model: z.string().min(1).max(128),
  key: z.string().min(1).max(1024).regex(/^[!-~]+$/),
});
type Credential = z.infer<typeof personalCredential>;
type Row = Target & { version: string; enabled: boolean; envelope: Buffer; context: string };

export const modelStatus = {
  model_unauthorized: 401, model_quota: 429, model_timeout: 504,
  model_guide_conflict: 409, model_unavailable: 503, model_conflict: 409, model_invalid: 400,
} as const;
export class ModelError extends Error {
  constructor(readonly code: keyof typeof modelStatus) { super(code); }
}

function masterKey(): Buffer {
  const path = process.env.BEANPILOT_MODEL_KEY_FILE;
  if (path && isAbsolute(path)) {
    try {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = fstatSync(fd);
        if (info.isFile() && [0o400, 0o600].includes(info.mode & 0o777) && info.size === 32) {
          const key = readFileSync(fd);
          if (key.length === 32) return key;
        }
      } finally { closeSync(fd); }
    } catch { /* Missing and unreadable key material both disable dispatch. */ }
  }
  throw new ModelError("model_unavailable");
}

export function keyFileReady(): boolean {
  try { masterKey().fill(0); return true; } catch { return false; }
}

function target({ provider, model }: Target) {
  const known = resolvePersonalModel({ provider, model });
  if (!known) throw new ModelError("model_invalid");
  return providerDestination(known);
}
type Destination = ReturnType<typeof target>;

// Bind a sealed credential to the current logical database. pg_dump into a
// new database must not silently activate the old provider. Physical restores
// require an explicit operator disable before reconnecting the application.
const contextSql = `concat_ws(':', (SELECT oid FROM pg_database WHERE datname=current_database()),
  'personal_model_credentials'::regclass::oid,
  CASE WHEN has_function_privilege('pg_control_system()', 'EXECUTE')
    THEN (SELECT system_identifier FROM pg_control_system()) END) AS context`;

function scopeValues(scope: ModelScope) {
  return [scope.userId, scope.workspaceId, scope.bindingId];
}

async function current(scope: ModelScope): Promise<Row | undefined> {
  const { rows } = await getPool().query<Row>(
    `SELECT provider, model, version, enabled, envelope, ${contextSql}
     FROM personal_model_credentials
     WHERE user_id=$1 AND workspace_id=$2 AND binding_id=$3`, scopeValues(scope));
  return rows[0];
}

// Keep ciphertext verification separate from opening the key. Reading the
// sidebar may need to know about a rotated master key but never needs plaintext.
function keys(scope: ModelScope, row: Target & { version: string; context: string }, root: Buffer, to: Destination) {
  const info = JSON.stringify([...scopeValues(scope), row.context, row.provider, row.model, to.binding, row.version]);
  const material = Buffer.from(hkdfSync("sha256", root, "beanpilot:personal-model:v1", info, 64));
  return { encryption: material.subarray(0, 32), mac: material.subarray(32), clear: () => material.fill(0) };
}

function checkEnvelope(scope: ModelScope, row: Row, root: Buffer) {
  const destination = target(row);
  const pair = keys(scope, row, root, destination);
  const ciphertext = row.envelope.subarray(32);
  const tag = createHmac("sha256", pair.mac).update(ciphertext).digest();
  if (row.envelope.length <= 32 || !timingSafeEqual(row.envelope.subarray(0, 32), tag)) {
    pair.clear();
    throw new ModelError("model_unauthorized");
  }
  return { ...pair, ciphertext, destination };
}

export async function personalMetadata(scope: ModelScope) {
  const row = await current(scope);
  if (!row) return null;
  let available = false;
  if (row.enabled) {
    try {
      const root = masterKey();
      try { checkEnvelope(scope, row, root).clear(); available = true; }
      finally { root.fill(0); }
    } catch { /* Retain metadata and the removal path even after rotation. */ }
  }
  return { provider: row.provider, model: row.model, version: row.version, available };
}

async function mutate(scope: ModelScope, fn: (tx: PoolClient) => Promise<void>) {
  const tx = await getPool().connect();
  try {
    await tx.query("BEGIN");
    if (scope.bindingId !== "hosted") {
      const result = await tx.query(
        `SELECT source_id, branch, config_version FROM standalone_bindings
         WHERE owner_user_id=$1 AND workspace_id=$2 FOR SHARE`, [scope.userId, scope.workspaceId]);
      if (!result.rows[0] || modelBindingId(result.rows[0]) !== scope.bindingId) {
        throw new ModelError("model_conflict");
      }
    }
    await fn(tx);
    await tx.query("COMMIT");
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally { tx.release(); }
}

// A proof is bound to the exact input and browser session. Its digest is
// short-lived and opaque to callers. Neither the key nor a reusable API
// credential is held between verification and the user's explicit save.
const proofs = new Map<string, { digest: Buffer; expires: number }>();
const lifetime = 120_000;
function proofDigest(scope: ModelScope, sessionId: string, value: Credential, version: string | null,
  root: Buffer, to: Destination) {
  return createHmac("sha256", root).update(JSON.stringify([
    "verify", ...scopeValues(scope), sessionId, value.provider, value.model, to.binding, version, value.key,
  ])).digest();
}

export async function verifyPersonal(scope: ModelScope, sessionId: string,
  value: Credential & { recipient_id?: string }, requestId: string, aborted?: AbortSignal) {
  const destination = target(value);
  // A form can outlive a deployment. Check the exact recipient shown when
  // it was opened before using any key, including the first probe.
  if (value.recipient_id === undefined ? !destination.legacy : value.recipient_id !== destination.recipientId) {
    throw new ModelError("model_conflict");
  }
  const version = (await current(scope))?.version ?? null;
  const root = masterKey();
  let digest: Buffer;
  try { digest = proofDigest(scope, sessionId, value, version, root, destination); }
  finally { root.fill(0); }
  const timeout = AbortSignal.timeout(12_000);
  const signal = aborted ? AbortSignal.any([aborted, timeout]) : timeout;
  const response = await providerCall(destination, value.key, requestId, {
    model: value.model, messages: [{ role: "user", content: "Reply OK." }], stream: false,
    ...(value.provider === "openai" ? { max_completion_tokens: 16 } : { max_tokens: 4 }),
  }, signal);
  try {
    const body = await response.json() as { choices?: { message?: { content?: unknown } }[] };
    if (typeof body.choices?.[0]?.message?.content !== "string") throw new Error();
  } catch { throw new ModelError(signal.aborted ? "model_timeout" : "model_unavailable"); }
  if (proofs.size >= 4096) throw new ModelError("model_quota");
  const proof = randomBytes(32).toString("base64url");
  proofs.set(proof, { digest, expires: Date.now() + lifetime });
  setTimeout(() => proofs.delete(proof), lifetime).unref();
  return { proof };
}

export async function savePersonal(scope: ModelScope, sessionId: string,
  value: Credential & { proof: string; version: string | null }) {
  const proof = proofs.get(value.proof);
  proofs.delete(value.proof);
  const destination = target(value);
  const root = masterKey();
  try {
    if (!proof || proof.expires <= Date.now() ||
      !timingSafeEqual(proof.digest, proofDigest(scope, sessionId, value, value.version, root, destination))) {
      throw new ModelError("model_conflict");
    }
    const version = randomUUID();
    await mutate(scope, async tx => {
      const { context } = (await tx.query(`SELECT ${contextSql}`)).rows[0];
      const pair = keys(scope, { ...value, version, context }, root, destination);
      const input = Buffer.from(value.key);
      try {
        const encrypted = await new CompactEncrypt(input)
          .setProtectedHeader({ alg: "dir", enc: "A256GCM" }).encrypt(pair.encryption);
        const tag = createHmac("sha256", pair.mac).update(encrypted).digest();
        const params = [...scopeValues(scope), value.provider, value.model, version, Buffer.concat([tag, Buffer.from(encrypted)])];
        // An update must never turn into an insert after a concurrent delete.
        const result = value.version === null
          ? await tx.query(`INSERT INTO personal_model_credentials
              (user_id,workspace_id,binding_id,provider,model,version,envelope)
              VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`, params)
          : await tx.query(`UPDATE personal_model_credentials
              SET provider=$4, model=$5, version=$6, envelope=$7, enabled=true
              WHERE user_id=$1 AND workspace_id=$2 AND binding_id=$3 AND version=$8`, [...params, value.version]);
        if (result.rowCount !== 1) throw new ModelError("model_conflict");
      } finally { input.fill(0); pair.clear(); }
    });
    return version;
  } finally { root.fill(0); }
}

export async function retirePersonal(scope: ModelScope, version: string, mode: "remove" | "disable") {
  await mutate(scope, async tx => {
    const command = mode === "remove"
      ? "DELETE FROM personal_model_credentials"
      : "UPDATE personal_model_credentials SET enabled=false";
    const result = await tx.query(`${command} WHERE user_id=$1 AND workspace_id=$2 AND binding_id=$3 AND version=$4`,
      [...scopeValues(scope), version]);
    if (result.rowCount !== 1) throw new ModelError("model_conflict");
  });
}

async function providerCall(to: Destination, key: string, requestId: string, body: object, signal: AbortSignal) {
  let response: Response;
  try {
    response = await fetch(to.endpoint, {
      method: "POST", redirect: "manual", signal,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-Request-Id": requestId },
      body: JSON.stringify(to.provider === "deepseek" ? { ...body, thinking: { type: "disabled" } } : body),
    });
  } catch { throw new ModelError(signal.aborted ? "model_timeout" : "model_unavailable"); }
  if (response.status !== 200 || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    const status = response.status;
    throw new ModelError(status === 401 || status === 403 ? "model_unauthorized"
      : status === 429 || status === 402 ? "model_quota"
      : status === 408 || status === 504 ? "model_timeout" : "model_unavailable");
  }
  return response;
}

export async function requireGrantLedger(source: ModelScope & { conversationId: string }) {
  if (!config.standalone && !await currentHostedLedger(source)) throw new ModelError("model_unauthorized");
}

// Only the relay calls this function. No public method can export a stored key.
export async function invokePersonal(
  source: PersonalSource & { conversationId: string }, requestId: string, body: object, signal: AbortSignal,
) {
  const row = await current(source);
  if (!row?.enabled || row.version !== source.version || row.provider !== source.provider || row.model !== source.model) {
    throw new ModelError("model_unauthorized");
  }
  const root = masterKey();
  try {
    const pair = checkEnvelope(source, row, root);
    try {
      const { plaintext } = await compactDecrypt(pair.ciphertext, pair.encryption,
        { keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"] });
      try {
        // A single grant can span multiple tool calls and repository changes.
        await requireGrantLedger(source);
        return providerCall(pair.destination, new TextDecoder().decode(plaintext), requestId, body, signal);
      }
      finally { plaintext.fill(0); }
    } finally { pair.clear(); }
  } finally { root.fill(0); }
}
