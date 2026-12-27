import { randomBytes } from "node:crypto";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { getDb } from "./drizzle.js";
import { activationTokens } from "./schema.js";

export type ActivationTokenInvalidReason = "expired" | "used" | "not_found";

export interface ActivationTokenCreateResult {
  id: string;
  token: string;
}

export interface ActivationTokenVerification {
  valid: boolean;
  email?: string;
  reason?: ActivationTokenInvalidReason;
}

export async function createActivationToken(email: string): Promise<ActivationTokenCreateResult> {
  const db = getDb();
  const id = uuid().replace(/-/g, "");
  const token = randomBytes(16).toString("hex");
  const normalizedEmail = email.trim().toLowerCase();

  await db.insert(activationTokens).values({
    id,
    email: normalizedEmail,
    token,
    expiresAt: sql`NOW() + INTERVAL '7 days'`,
  });

  return { id, token };
}

export async function verifyActivationToken(token: string): Promise<ActivationTokenVerification> {
  const db = getDb();
  const row = await db.query.activationTokens.findFirst({
    columns: {
      email: true,
      expiresAt: true,
      usedAt: true,
    },
    where: eq(activationTokens.token, token),
  });
  if (!row) return { valid: false, reason: "not_found" };
  if (row.usedAt) return { valid: false, reason: "used" };
  if (row.expiresAt.getTime() <= Date.now()) return { valid: false, reason: "expired" };
  return { valid: true, email: row.email };
}

/** Return the latest unused, unexpired activation token for an invited email. */
export async function findActiveActivationToken(email: string): Promise<ActivationTokenCreateResult | null> {
  const db = getDb();
  const normalizedEmail = email.trim().toLowerCase();
  const row = await db.query.activationTokens.findFirst({
    columns: {
      id: true,
      token: true,
    },
    where: and(
      eq(sql`LOWER(${activationTokens.email})`, normalizedEmail),
      isNull(activationTokens.usedAt),
      gt(activationTokens.expiresAt, sql`NOW()`),
    ),
    orderBy: [desc(activationTokens.expiresAt), desc(activationTokens.createdAt)],
  });
  return row ? { id: row.id, token: row.token } : null;
}

/** Reuse a retained invite only when all its tokens are unused and expired. */
export async function renewExpiredActivationToken(email: string): Promise<ActivationTokenCreateResult | null> {
  const normalizedEmail = email.trim().toLowerCase();
  return getDb().transaction(async (tx) => {
    // Serialize renewal for the same email without exposing or storing lock keys.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${normalizedEmail}, 0))`);
    const previous = await tx.query.activationTokens.findMany({
      columns: { expiresAt: true, usedAt: true },
      where: eq(sql`LOWER(${activationTokens.email})`, normalizedEmail),
    });
    if (previous.length === 0 || previous.some((row) => row.usedAt || row.expiresAt.getTime() > Date.now())) return null;
    const result = { id: uuid().replace(/-/g, ""), token: randomBytes(16).toString("hex") };
    await tx.insert(activationTokens).values({
      ...result,
      email: normalizedEmail,
      expiresAt: sql`NOW() + INTERVAL '7 days'`,
    });
    return result;
  });
}

export async function markActivationTokenUsed(token: string): Promise<void> {
  const db = getDb();
  await db
    .update(activationTokens)
    .set({ usedAt: sql`NOW()` })
    .where(and(eq(activationTokens.token, token), isNull(activationTokens.usedAt)));
}
