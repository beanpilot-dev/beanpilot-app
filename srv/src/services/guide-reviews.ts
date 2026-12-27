import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getPool } from "../db/pool.js";
import { ProposalMemory } from "../lib/standalone-proposal-memory.js";
import {
  bindingFingerprint, finishPermission, guideConflict, startPermission, type ChatGuide,
} from "./guide-consent.js";
import {
  guideChangeSchema, ownerGuideStatus, prepareOwnerGuide, publishOwnerGuide, sameGuideTarget,
  type GuideChange, type OwnerGuidePreview,
} from "./ledger-guide.js";
import { modelScope, selectionState } from "./model-policy.js";

export const reviewDecision = z.strictObject({
  review_id: z.uuid(), decision: z.enum(["approve", "discard", "undo"]), remember: z.boolean().optional(),
});

interface Body {
  preview: OwnerGuidePreview;
  conversationId: string;
  recipient: string;
  permissionRevision: string;
}

// Never put memory content into chat history or the hosted pending_action store.
const bodies = new ProposalMemory();

async function reserve(userId: string, input: Omit<Body, "permissionRevision">) {
  // A grant can only be renewed if the owner has not revoked it since preview.
  const permissionRevision = await startPermission({ userId, workspaceId: input.preview.workspaceId });
  const body: Body = { ...input, permissionRevision };
  const review_id = randomUUID();
  if (bodies.issuedBy(userId).length >= 12 ||
      !bodies.reserve(review_id, JSON.stringify(body), body.preview.expiresAt.getTime(), userId)) guideConflict();
  return { status: "pending" as const, review_id, guide: body.preview.guide, diff: body.preview.exactReview.diff };
}

export async function suggestGuide(userId: string, requestId: string, conversationId: string,
  guide: ChatGuide, change: unknown) {
  const args = guideChangeSchema.safeParse(change);
  if (!args.success || args.data.expected_head_sha !== guide.context.head_sha
    || (args.data.action !== "add" && !guide.context.digest)) guideConflict();
  const preview = await prepareOwnerGuide(userId, requestId, args.data);
  if (!preview) return { type: "guide_unchanged", content: "", require_user_input: false };
  if (!sameGuideTarget(guide.status, preview)
    || preview.guide.old_digest !== (guide.status.guide?.digest ?? null)) guideConflict();
  return { type: "guide_review", content: "", is_task_complete: false, require_user_input: true,
    ...await reserve(userId, { preview, conversationId, recipient: guide.recipient }) };
}

async function reverse(userId: string, requestId: string, body: Body, commit: string) {
  const current = await ownerGuideStatus(userId, requestId);
  const old = body.preview.guide;
  if (old.action === "clear" || !current || !sameGuideTarget(current, body.preview) ||
    current.head_sha !== commit || (current.guide?.digest ?? null) !== old.new_digest) guideConflict();
  const args: GuideChange = {
    action: old.action === "add" ? "remove" : old.action === "remove" ? "add" : "replace",
    ...(old.after && { before: old.after }), ...(old.before && { after: old.before }),
    expected_head_sha: current.head_sha,
  };
  const preview = await prepareOwnerGuide(userId, requestId, args);
  if (!preview || !sameGuideTarget(current, preview)) guideConflict();
  return reserve(userId, { ...body, preview });
}

// Only this process holds the body. Serialize competing decisions here, and
// use the DB claim below for durable, at-most-once publication across restarts.
const deciding = new Set<string>();

export async function decideGuide(userId: string, requestId: string, input: z.infer<typeof reviewDecision>) {
  const key = input.review_id;
  if (deciding.has(key)) guideConflict();
  deciding.add(key);
  try {
    return await decideExclusive(userId, requestId, input);
  } finally {
    deciding.delete(key);
  }
}

async function decideExclusive(userId: string, requestId: string, input: z.infer<typeof reviewDecision>) {
  const scope = await modelScope(userId);
  const key = input.review_id;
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
  const body: Body = JSON.parse(raw);
  const { preview, conversationId, recipient } = body;
  preview.expiresAt = new Date(preview.expiresAt);
  if (preview.workspaceId !== scope.workspaceId) guideConflict();
  if (input.decision === "undo" && prior?.commit_sha) return reverse(userId, requestId, body, prior.commit_sha);
  if (prior || input.decision === "undo") guideConflict();
  if (input.decision === "discard") {
    bodies.drop(key);
    return { status: "discarded" };
  }

  // Claim once before handing off to Git. A lost response or process restart
  // leaves evidence for reconciliation and never causes an automatic retry.
  const revision = body.permissionRevision;
  const claim = await getPool().query(
    `INSERT INTO guide_publications(id,user_id,workspace_id,binding,base_head_sha)
     VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
    [key, userId, scope.workspaceId, bindingFingerprint(preview), preview.baseHeadSha]);
  if (!claim.rowCount) return { status: "unknown" };
  const result = await publishOwnerGuide(userId, requestId, key, preview);
  if (result.outcome === "unknown") return { status: "unknown" };
  const commit = result.outcome === "succeeded" ? result.receipt.commit_sha : null;
  await getPool().query("UPDATE guide_publications SET outcome=$2,commit_sha=$3 WHERE id=$1",
    [key, result.outcome, commit]);
  if (result.outcome !== "succeeded") guideConflict();

  // An approval is valid without a live model. Renewing a recipient grant
  // requires a separate explicit choice and a fresh check of the actual file.
  let remembered = false;
  if (input.remember && preview.guide.new_digest) {
    try {
      const current = await ownerGuideStatus(userId, requestId);
      const { response } = await selectionState(scope, conversationId, true);
      if (current && sameGuideTarget(current, preview) && current.head_sha === commit &&
          current.guide?.digest === preview.guide.new_digest &&
          response.selected?.available && response.selected.id === recipient) {
        remembered = await finishPermission(scope, revision, {
          binding: bindingFingerprint(preview), model_id: recipient, digest: preview.guide.new_digest,
        });
      }
    } catch { /* Publication succeeded. Leave the recipient unapproved. */ }
  }
  if (!remembered) await finishPermission(scope, revision);
  return { status: "applied", remembered };
}
