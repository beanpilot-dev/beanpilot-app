import { z } from "zod";

export const ledgerRevision = z.string().regex(/^[0-9a-f]{40}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const sentence = z.string().min(1).max(1_000).refine(value =>
  [...value].length <= 500 && value.trim() === value && !value.startsWith("- ")
  && !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(value));
const edit = z.object({
  action: z.enum(["add", "replace", "remove", "clear"]),
  before: sentence.optional(), after: sentence.optional(),
});

function exactArguments({ action, before, after }: z.infer<typeof edit>): boolean {
  return (before !== undefined) === (action === "replace" || action === "remove")
      && (after !== undefined) === (action === "replace" || action === "add");
}
export const guideChangeSchema = edit.extend({ expected_head_sha: ledgerRevision }).strict()
  .refine(exactArguments, "Provide after for add, before and after for replace, before for remove and neither for clear.");
export type GuideChange = z.infer<typeof guideChangeSchema>;

const guideInfo = z.discriminatedUnion("state", [
  z.object({ version: z.literal(1), state: z.literal("available"), digest }),
  z.object({ version: z.literal(1), state: z.literal("absent") }),
  z.object({ version: z.literal(1), state: z.literal("rejected"),
    reason: z.enum(["too_large", "invalid_text", "invalid_file", "unsupported_version"]).optional() }),
]);
export type GuideInfo = { version: 1; state: "available" | "absent" | "rejected"; digest?: string; reason?: string };

const text = z.string().max(8192).refine(value => Buffer.byteLength(value) <= 8192
  && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Cs}]/u.test(value));

// Do not copy private runtime fields or text into a status-only response.
export function projectGuide(value: unknown, include = false): (GuideInfo & { text?: string }) | undefined {
  if (value === undefined) return undefined;
  const parsed = guideInfo.safeParse(value);
  if (!parsed.success) throw new Error("Invalid guide status");
  if (include && parsed.data.state === "available") {
    const body = text.safeParse((value as Record<string, unknown>).text);
    if (!body.success) throw new Error("Invalid guide text");
    return { ...parsed.data, text: body.data };
  }
  return parsed.data;
}

export const guideReviewSchema = edit.extend({
  old_digest: digest.nullable(), new_digest: digest.nullable(),
  created: z.boolean(), deleted: z.boolean(),
}).strict().refine(exactArguments).refine(value =>
  value.created === (value.old_digest === null) && value.deleted === (value.new_digest === null)
  && value.old_digest !== value.new_digest && (!value.created || value.action === "add")
  && (!value.deleted || value.action === "remove" || value.action === "clear")
  && (value.action !== "clear" || value.deleted));
export type GuideReview = z.infer<typeof guideReviewSchema>;

export const guideFailureCode = z.enum(["CONCURRENT_REVISION", "GUIDE_CONFLICT", "GUIDE_UNAVAILABLE",
  "INVALID_ARGUMENTS", "INPUT_TOO_LARGE", "VALIDATION_FAILED"]);
export class GuideUnavailable extends Error {
  constructor(readonly code: z.infer<typeof guideFailureCode> = "GUIDE_UNAVAILABLE") { super(code); }
}
