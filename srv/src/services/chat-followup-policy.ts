import { createHash } from "node:crypto";
import { z } from "zod";
import type { Conversation } from "../db/conversations.js";
import type { WorkspaceStorage } from "./workspace-storage.js";
import { choiceInput, modelBindingId } from "./model-policy.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);

// Store only the original calendar day and opaque identifiers. The original
// message is subject to normal history retention, including in-memory only
// retention on a standalone deployment.
export const followupPolicy = z.strictObject({
  as_of: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  recipient: choiceInput,
  scope: digest,
  guide: digest.nullable(),
});

export function followupScope(conversation: Conversation, storage: WorkspaceStorage) {
  const { ledger } = storage;
  return createHash("sha256").update(JSON.stringify([
    conversation.id, conversation.user_id, conversation.workspace_id, conversation.tag, conversation.account_whitelist,
    storage.kind, storage.kind === "github" ? storage.repositoryId
      : storage.kind === "standalone" ? modelBindingId(storage.binding) : null,
    ledger.management_id, ledger.entry_path, ledger.sidecar_main_path, ledger.sidecar_write_dir,
  ])).digest("hex");
}
