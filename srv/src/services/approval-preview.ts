import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { LedgerPayload } from "./agent.js";
import { ledgerLayout } from "./ledger-access.js";
import { previewSchema, reviewSchema } from "./ledger-tool-contract.js";
import type { DeploymentBinding } from "./standalone-runtime.js";

export type ReviewKind = "transaction" | "price" | "guide_change" | "change_set";
export interface ReviewStats {
  kind: ReviewKind;
  counts: [number, number, number] | null;
}

// Never index titles, summaries, warnings or user-provided directive fields.
export function reviewStats(actionType: string, operations: unknown): ReviewStats {
  if (actionType === "guide_change") return { kind: "guide_change", counts: null };
  const unknown: ReviewStats = { kind: "change_set", counts: null };
  if (!Array.isArray(operations) || !operations.length) return unknown;
  const counts: [number, number, number] = [0, 0, 0];
  const kind = operations[0]?.kind;
  for (const operation of operations) {
    switch (operation?.type) {
      case "insert": counts[0]++; break;
      case "replace": counts[1]++; break;
      case "delete": counts[2]++; break;
      default: return unknown;
    }
  }
  return {
    kind: (kind === "transaction" || kind === "price") && operations.every(op => op.kind === kind)
      ? kind : "change_set",
    counts,
  };
}

export interface ChatReviewTarget {
  owner: string;
  managementId: string | null;
  branch: string;
  deployment?: DeploymentBinding;
  hosted?: { ledger: LedgerPayload; url: string };
}

const chatAction = previewSchema.shape.action.extend({
  display: z.looseObject({ kind: z.literal("change_set_preview"), summary: z.string() }),
});

// Hosted chat carries the Core review as display.items. Standalone carries it
// as display.review. Both must match the immutable action and the target. The
// public projection uses the same allow-list as an MCP change-set review.
export function projectChatReview(
  payload: Record<string, unknown>, display: Record<string, unknown> | undefined,
  base: string | null | undefined, target: ChatReviewTarget,
) {
  const { owner, branch, managementId, deployment, hosted } = target;
  if (!base || !managementId || !display || !isDeepStrictEqual(display, payload.display)) return null;
  const parsed = chatAction.safeParse(payload);
  if (!parsed.success) return null;
  const { execution_spec: spec, runtime_seal: seal } = parsed.data;
  if (Boolean(deployment) !== Boolean(seal) || (!deployment && !hosted)) return null;
  const binding = {
    owner, branch, management_id: managementId, base_head_sha: base,
    ...(hosted ? {
      ledger: ledgerLayout(hosted.ledger),
      source_digest: createHash("sha256").update(hosted.url).digest("hex"),
    } : { deployment }),
  };
  if (!isDeepStrictEqual(spec.runtime_binding, binding)) return null;
  const result = reviewSchema.safeParse(deployment ? display.review : {
    ...display, title: display.summary, operations: display.items, validation: payload.validation, owner, branch,
  });
  if (!result.success) return null;
  const review = result.data;
  if (review.owner !== owner || review.branch !== branch || review.base_head_sha !== base
    || display.diff !== review.diff || spec.mutation_plan.operations.length !== review.operations.length
    || (hosted && spec.base_head_sha !== base)) return null;
  return review;
}
