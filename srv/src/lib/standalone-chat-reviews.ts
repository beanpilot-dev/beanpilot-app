import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { ProposalMemory } from "./standalone-proposal-memory.js";
import type { ReviewStats } from "../services/approval-preview.js";

const bodies = new ProposalMemory();
type Identity = { id: string; workspaceId: string; conversationId: string; payloadDigest: string; expiresAt: Date };
function associated(row: Identity) {
  return Buffer.from(JSON.stringify([row.id, row.workspaceId, row.conversationId, row.payloadDigest, row.expiresAt.getTime()]));
}

export function storeReview(row: Identity, action: Record<string, unknown>, stats?: ReviewStats) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", bodies.key, nonce);
  cipher.setAAD(associated(row));
  const body = Buffer.concat([nonce, cipher.update(JSON.stringify(action)), cipher.final(), cipher.getAuthTag()]);
  if (!bodies.reserve(row.id, body.toString("base64"), row.expiresAt.getTime(), row.conversationId, stats)) {
    throw new Error("Review unavailable");
  }
}

export function liveChatReviews() { return bodies.liveReviews(); }

export function readReview(row: Identity): Record<string, unknown> | undefined {
  const encoded = bodies.read(row.id);
  if (!encoded) return;
  const body = Buffer.from(encoded, "base64");
  const decipher = createDecipheriv("aes-256-gcm", bodies.key, body.subarray(0, 12));
  decipher.setAuthTag(body.subarray(-16));
  decipher.setAAD(associated(row));
  return JSON.parse(Buffer.concat([decipher.update(body.subarray(12, -16)), decipher.final()]).toString());
}

export function dropReview(id: string) { bodies.drop(id); }
