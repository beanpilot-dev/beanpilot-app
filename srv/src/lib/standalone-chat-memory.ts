import type { ConversationBlock } from "../db/conversation-messages.js";

// Shared services still allocate durable sequence numbers and receipt IDs.
// Standalone transcripts can include ledger excerpts, so only this process
// holds their contents. Never use these records to reconstruct a review.
type Body = { blocks: ConversationBlock[]; content?: string | null };
const entries = new Map<string, { encoded: string; bytes: number }>();
const maxBytes = 16 * 1024 * 1024;
let bytes = 0;

export function retainBody(id: string, value: Body) {
  const encoded = JSON.stringify({ blocks: value.blocks, content: value.content ?? null });
  const size = Buffer.byteLength(encoded);
  if (size > maxBytes || entries.has(id)) return;
  while (entries.size && bytes + size > maxBytes) {
    const oldest = entries.keys().next().value!;
    bytes -= entries.get(oldest)!.bytes;
    entries.delete(oldest);
  }
  entries.set(id, { encoded, bytes: size });
  bytes += size;
}

export function readBody(id: string): Body | undefined {
  const entry = entries.get(id);
  return entry && JSON.parse(entry.encoded);
}
