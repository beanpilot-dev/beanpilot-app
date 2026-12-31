import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getPool } from "../db/pool.js";
import { ProposalMemory } from "../lib/standalone-proposal-memory.js";
import { bindingFingerprint, guideConflict, guidePanel, type ChatGuide } from "./guide-context.js";
import {
  ownerGuideStatus, prepareOwnerGuide, publishOwnerGuide, sameGuideTarget,
  type GuideChange, type OwnerGuidePreview,
} from "./ledger-guide.js";
import { modelScope } from "./model-policy.js";

export const reviewDecision = z.strictObject({
  review_id: z.uuid(), decision: z.enum(["approve", "discard", "undo"]),
});
export const documentEdit = z.strictObject({
  action: z.literal("clear"),
  binding: z.string().regex(/^[0-9a-f]{64}$/),
  expected_head_sha: z.string().regex(/^[0-9a-f]{40}$/),
});

interface DraftOrigin {
  conversationId: string;
  messageId: string;
  sequence: number;
  runId: string;
  recipient: string;
  revision: string;
}

interface Draft extends OwnerGuidePreview {
  origin: DraftOrigin;
}

// The document, proposal and inverse stay in bounded memory. No draft
// survives a restart. Only the idempotency claim and receipt are durable.
const bodies = new ProposalMemory();
const deciding = new Set<string>();

function reserve(userId: string, preview: Draft) {
  // A new turn supersedes earlier unaccepted suggestions. Keep an undo
  // handle based on a previous HEAD and never evict a newer concurrent turn.
  for (const key of bodies.issuedBy(userId)) {
    const raw = bodies.read(key);
    if (!raw || deciding.has(key)) continue;
    const earlier: Draft = JSON.parse(raw);
    if (earlier.origin.conversationId !== preview.origin.conversationId) continue;
    if (earlier.origin.sequence >= preview.origin.sequence) guideConflict();
    if (earlier.baseHeadSha === preview.baseHeadSha) bodies.drop(key);
  }
  const id = randomUUID();
  if (bodies.issuedBy(userId).length >= 12 ||
      !bodies.reserve(id, JSON.stringify(preview), preview.expiresAt.getTime(), userId)) guideConflict();
  return { review_id: id, guide: preview.guide, diff: preview.exactReview.diff };
}

async function publish(userId: string, requestId: string, key: string, preview: OwnerGuidePreview, origin?: DraftOrigin) {
  // A claim precedes the only Git handoff. A lost response must never trigger
  // a second write, including after process restart.
  // Check the final message and model revision in the claim itself. A new
  // turn (including one in another tab) invalidates an unaccepted draft.
  const claim = await getPool().query(
    `INSERT INTO guide_publications(id,user_id,workspace_id,binding,base_head_sha)
     SELECT $1,$2,$3,$4,$5 WHERE $6::text IS NULL OR EXISTS (
       SELECT 1 FROM conversations c JOIN model_selections m
         ON m.conversation_id=c.id AND m.workspace_id=c.workspace_id AND m.user_id=c.user_id
       JOIN agent_runs r ON r.conversation_id=c.id
       WHERE c.user_id=$2 AND c.workspace_id=$3 AND c.id=$6 AND m.revision=$7
         AND r.id=$8 AND r.status='succeeded' AND r.final_assistant_message_id=$9
         AND $9=(SELECT id FROM conversation_messages WHERE conversation_id=c.id ORDER BY sequence DESC LIMIT 1)
     ) ON CONFLICT DO NOTHING`,
    [key, userId, preview.workspaceId, bindingFingerprint(preview), preview.baseHeadSha,
      origin?.conversationId ?? null, origin?.revision ?? null, origin?.runId ?? null, origin?.messageId ?? null]);
  if (!claim.rowCount) guideConflict();
  const older = bodies.issuedBy(userId);
  const result = await publishOwnerGuide(userId, requestId, key, preview);
  if (result.outcome === "unknown") return { status: "unknown" as const };
  const commit = result.outcome === "succeeded" ? result.receipt.commit_sha : null;
  try {
    await getPool().query("UPDATE guide_publications SET outcome=$2,commit_sha=$3 WHERE id=$1",
      [key, result.outcome, commit]);
  } catch {
    return { status: "unknown" as const };
  }
  if (result.outcome !== "succeeded") {
    bodies.drop(key);
    guideConflict();
  }
  // Only edits based on the published HEAD can still be approved. Retire
  // older receipts for this target so repeated edits do not fill the cache.
  for (const id of older) {
    if (id === key || deciding.has(id)) continue;
    const raw = bodies.read(id);
    if (!raw) continue;
    const old: OwnerGuidePreview = JSON.parse(raw);
    if (old.baseHeadSha !== commit && sameGuideTarget(old, preview)) bodies.drop(id);
  }
  if (preview.guide.deleted) bodies.drop(key);
  return { status: "applied" as const };
}

export async function suggestGuide(userId: string, requestId: string,
  guide: ChatGuide, change: GuideChange, origin: DraftOrigin) {
  if (!guide.context || change.expected_head_sha !== guide.context.head_sha
    || (change.action !== "add" && !guide.context.digest)) guideConflict();
  const preview = await prepareOwnerGuide(userId, requestId, guide.status, change);
  const event = { content: "", require_user_input: false };
  if (!preview) return { ...event, type: "guide_unchanged" };
  if (!sameGuideTarget(guide.status, preview)
    || preview.guide.old_digest !== (guide.status.guide?.digest ?? null)) guideConflict();
  return { ...event, type: "guide_review", ...reserve(userId, { ...preview, origin }) };
}

// Only a confirmed clear remains available in the document view. Editing
// a paragraph always goes through an owner-reviewed conversation draft.
export async function editDocument(userId: string, requestId: string, input: z.infer<typeof documentEdit>) {
  const scope = await modelScope(userId);
  const { binding, ...args } = input;
  const status = await ownerGuideStatus(userId, requestId, true);
  if (!status?.editable || status.workspaceId !== scope.workspaceId || binding !== bindingFingerprint(status)
    || status.head_sha !== args.expected_head_sha || status.guide?.state !== "available") guideConflict();
  const preview = await prepareOwnerGuide(userId, requestId, status, args).catch(guideConflict);
  if (!preview || !sameGuideTarget(status, preview) || status.guide.digest !== preview.guide.old_digest) guideConflict();
  return publish(userId, requestId, randomUUID(), preview);
}

async function reverse(userId: string, requestId: string, previous: OwnerGuidePreview, commit: string) {
  const old = previous.guide;
  const current = await ownerGuideStatus(userId, requestId);
  if (old.deleted || !current || !sameGuideTarget(current, previous) ||
    current.head_sha !== commit || (current.guide?.digest ?? null) !== old.new_digest) guideConflict();
  const args: GuideChange = {
    action: old.action === "add" ? "remove" : old.action === "remove" ? "add" : "replace",
    ...(old.after && { before: old.after }), ...(old.before && { after: old.before }),
    expected_head_sha: current.head_sha,
  };
  const preview = await prepareOwnerGuide(userId, requestId, current, args, previous.baseHeadSha).catch(guideConflict);
  if (!preview || !sameGuideTarget(current, preview) || preview.guide.new_digest !== old.old_digest
    || preview.guide.old_digest !== old.new_digest) guideConflict();
  return publish(userId, requestId, randomUUID(), preview);
}

export async function decideGuide(userId: string, requestId: string, input: z.infer<typeof reviewDecision>) {
  const key = input.review_id;
  if (deciding.has(key)) guideConflict();
  deciding.add(key);
  try {
    const scope = await modelScope(userId);
    const receipt = await getPool().query<{ commit_sha: string | null; outcome: string }>(
      "SELECT outcome,commit_sha FROM guide_publications WHERE id=$1 AND workspace_id=$2 AND user_id=$3",
      [key, scope.workspaceId, userId]);
    const prior = receipt.rows[0];
    if (prior && input.decision === "approve") {
      if (prior.outcome === "failed") guideConflict();
      return { status: prior.commit_sha ? "applied" : "unknown" };
    }
    const raw = bodies.read(key);
    if (!raw || bodies.issuer(key) !== userId) guideConflict();
    const preview: Draft = JSON.parse(raw);
    preview.expiresAt = new Date(preview.expiresAt);
    if (preview.workspaceId !== scope.workspaceId) guideConflict();
    if (input.decision === "undo" && prior?.commit_sha) {
      const result = await reverse(userId, requestId, preview, prior.commit_sha);
      bodies.drop(key);
      return result;
    }
    if (prior || input.decision === "undo") guideConflict();
    if (input.decision === "discard") {
      bodies.drop(key);
      return { status: "discarded" };
    }
    const { origin } = preview;
    const panel = await guidePanel(userId, requestId, origin.conversationId);
    if (!("choice" in panel) || panel.binding !== bindingFingerprint(preview) ||
        panel.choice.id !== origin.recipient || panel.choice.revision !== origin.revision) guideConflict();
    return await publish(userId, requestId, key, preview, origin);
  } finally {
    deciding.delete(key);
  }
}
