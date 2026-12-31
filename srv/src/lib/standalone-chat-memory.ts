import type { ConversationBlock } from "../db/conversation-messages.js";

// Shared services still allocate durable sequence numbers and receipt IDs.
// Standalone transcripts can include ledger excerpts, so only this process
// holds their contents. Never use these records to reconstruct a review.
type Body = { blocks: ConversationBlock[]; content?: string | null };
type Review = { conversationId: string; actionIds: string[]; legacyActions: string[] };
const entries = new Map<string, { encoded: string; bytes: number; review?: Review }>();
const maxBytes = 16 * 1024 * 1024;
let bytes = 0;

export function retainBody(id: string, value: Body, conversationId?: string) {
  const encoded = JSON.stringify({ blocks: value.blocks, content: value.content ?? null });
  const size = Buffer.byteLength(encoded);
  if (size > maxBytes || entries.has(id)) return;
  while (entries.size && bytes + size > maxBytes) {
    const oldest = entries.keys().next().value!;
    bytes -= entries.get(oldest)!.bytes;
    entries.delete(oldest);
  }
  let review: Review | undefined;
  if (conversationId) {
    for (const block of value.blocks) {
      const actionId = ("pending_action" in block && block.pending_action?.id)
        || ("pending_action_id" in block && block.pending_action_id);
      if (actionId) {
        review ??= { conversationId, actionIds: [], legacyActions: [] };
        review.actionIds.push(actionId);
      } else if (block.type === "ui_action" && block.target_message_id && block.target_block_id) {
        // Target-only receipts may refer to a durable preview. Match the
        // exact target later alongside database results in sequence order.
        review ??= { conversationId, actionIds: [], legacyActions: [] };
        review.legacyActions.push(block.action);
      }
    }
  }
  entries.set(id, { encoded, bytes: size, review });
  bytes += size;
}

// Filter by the already-persisted message identity. No transient action
// details enter PostgreSQL. Eviction removes the marker along with the body.
export function retainedReviewIds(conversationId: string, actionIds: string[], kind: string): string[] {
  const wanted = new Set(actionIds);
  const ids: string[] = [];
  for (const [id, entry] of entries) {
    const review = entry.review;
    if (review?.conversationId !== conversationId) continue;
    if (review.actionIds.some((action) => wanted.has(action)) || review.legacyActions.includes(kind)) {
      ids.push(id);
    }
  }
  return ids;
}

export function readBody(id: string): Body | undefined {
  const entry = entries.get(id);
  return entry && JSON.parse(entry.encoded);
}
