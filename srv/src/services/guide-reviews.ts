import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getPool } from "../db/pool.js";
import { ProposalMemory } from "../lib/standalone-proposal-memory.js";
import { bindingFingerprint, guideConflict, type ChatGuide } from "./guide-context.js";
import {
  guideChangeSchema, ownerGuideStatus, prepareOwnerGuide, publishOwnerGuide, sameGuideTarget,
  type GuideChange, type OwnerGuidePreview,
} from "./ledger-guide.js";
import { modelScope } from "./model-policy.js";

export const reviewDecision = z.strictObject({
  review_id: z.uuid(), decision: z.enum(["approve", "discard", "undo"]),
});
const documentVersion = {
  binding: z.string().regex(/^[0-9a-f]{64}$/),
  expected_head_sha: z.string().regex(/^[0-9a-f]{40}$/),
};
export const documentEdit = z.discriminatedUnion("action", [
  z.strictObject({ ...documentVersion, action: z.literal("remove"), before: z.string().min(1).max(1000) }),
  z.strictObject({ ...documentVersion, action: z.literal("clear") }),
]);

// Only a pending clear or a short-lived inverse needs a body. Never add either
// to the stored chat transcript or regular transaction approval queue.
const bodies = new ProposalMemory();
const deciding = new Set<string>();

function reserve(userId: string, preview: OwnerGuidePreview) {
  const id = randomUUID();
  if (bodies.issuedBy(userId).length >= 12 ||
      !bodies.reserve(id, JSON.stringify(preview), preview.expiresAt.getTime(), userId)) guideConflict();
  return { review_id: id, guide: preview.guide, diff: preview.exactReview.diff };
}

async function publish(userId: string, requestId: string, key: string, preview: OwnerGuidePreview) {
  // A claim precedes the only Git handoff. A lost response must never trigger
  // a second write, including after process restart.
  const claim = await getPool().query(
    `INSERT INTO guide_publications(id,user_id,workspace_id,binding,base_head_sha)
     VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
    [key, userId, preview.workspaceId, bindingFingerprint(preview), preview.baseHeadSha]);
  if (!claim.rowCount) return { status: "unknown" as const };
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
  if (preview.guide.action === "clear") bodies.drop(key);
  return { status: "applied" as const };
}

async function save(userId: string, requestId: string, preview: OwnerGuidePreview) {
  const details = reserve(userId, preview);
  const result = await publish(userId, requestId, details.review_id, preview);
  return result.status === "applied" ? { ...result, ...details } : result;
}

export async function suggestGuide(userId: string, requestId: string,
  guide: ChatGuide, change: unknown, autoSave: boolean) {
  const args = guideChangeSchema.safeParse(change);
  if (!guide.context || !args.success || args.data.expected_head_sha !== guide.context.head_sha
    || (args.data.action !== "add" && !guide.context.digest)) guideConflict();
  const event = { content: "", require_user_input: false };
  // Only private Core can attest to an explicit current-turn instruction.
  // An old Core, a model tool call alone or a file cannot authorize an edit.
  if (!autoSave && args.data.action !== "clear") return { ...event, type: "guide_skipped" };
  const preview = await prepareOwnerGuide(userId, requestId, args.data);
  if (!preview) return { ...event, type: "guide_unchanged" };
  if (!sameGuideTarget(guide.status, preview)
    || preview.guide.old_digest !== (guide.status.guide?.digest ?? null)) guideConflict();
  if (preview.guide.action === "clear") {
    return { type: "guide_review", content: "", is_task_complete: false, require_user_input: true,
      ...reserve(userId, preview) };
  }
  const result = await save(userId, requestId, preview);
  return result.status === "applied" ? { ...event, type: "guide_updated", ...result }
    : { ...event, type: "guide_unknown" };
}

// The owner clicked remove or explicitly confirmed clear in the document view.
// Only these two operations are available here. Never accept a path or after.
export async function editDocument(userId: string, requestId: string, input: z.infer<typeof documentEdit>) {
  const scope = await modelScope(userId);
  const { binding, ...args } = input;
  const preview = await prepareOwnerGuide(userId, requestId, args).catch(guideConflict);
  if (!preview) return { status: "unchanged" };
  if (scope.workspaceId !== preview.workspaceId || binding !== bindingFingerprint(preview)) guideConflict();
  return save(userId, requestId, preview);
}

async function reverse(userId: string, requestId: string, previous: OwnerGuidePreview, commit: string) {
  const old = previous.guide;
  const current = await ownerGuideStatus(userId, requestId);
  if (old.action === "clear" || !current || !sameGuideTarget(current, previous) ||
    current.head_sha !== commit || (current.guide?.digest ?? null) !== old.new_digest) guideConflict();
  const args: GuideChange = {
    action: old.action === "add" ? "remove" : old.action === "remove" ? "add" : "replace",
    ...(old.after && { before: old.after }), ...(old.before && { after: old.before }),
    expected_head_sha: current.head_sha,
  };
  const preview = await prepareOwnerGuide(userId, requestId, args, previous.baseHeadSha).catch(guideConflict);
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
    const preview: OwnerGuidePreview = JSON.parse(raw);
    preview.expiresAt = new Date(preview.expiresAt);
    if (preview.workspaceId !== scope.workspaceId) guideConflict();
    if (input.decision === "undo" && prior?.commit_sha) {
      const result = await reverse(userId, requestId, preview, prior.commit_sha);
      bodies.drop(key);
      return result;
    }
    if (prior || input.decision === "undo" || preview.guide.action !== "clear") guideConflict();
    if (input.decision === "discard") {
      bodies.drop(key);
      return { status: "discarded" };
    }
    return await publish(userId, requestId, key, preview);
  } finally {
    deciding.delete(key);
  }
}
