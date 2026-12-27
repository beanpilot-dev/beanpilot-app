import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { getDb } from "./drizzle.js";
import { accounts, activationTokens, users } from "./schema.js";
import { isUniqueConstraintViolation } from "./errors.js";

class InvalidActivationTokenError extends Error {}

export async function userEmailExists(email: string): Promise<boolean> {
  const db = getDb();
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(sql`LOWER(${users.email})`, email.trim().toLowerCase()))
    .limit(1);
  return rows.length > 0;
}

export async function registerActivatedUser(input: {
  token: string;
  expectedEmail: string;
  userId: string;
  accountId: string;
  name: string;
  passwordHash: string;
  locale?: string | null;
}): Promise<"ok" | "invalid_token" | "email_taken"> {
  const db = getDb();
  try {
    return await db.transaction(async (tx) => {
      const tokenRows = await tx
        .update(activationTokens)
        .set({ usedAt: sql`NOW()` })
        .where(and(
          eq(activationTokens.token, input.token),
          isNull(activationTokens.usedAt),
          gt(activationTokens.expiresAt, sql`NOW()`),
        ))
        .returning({ email: activationTokens.email });
      const tokenEmail = tokenRows[0]?.email.trim().toLowerCase();
      if (!tokenEmail || tokenEmail !== input.expectedEmail.trim().toLowerCase()) {
        throw new InvalidActivationTokenError();
      }

      await tx.insert(users).values({
        id: input.userId,
        name: input.name,
        email: input.expectedEmail,
        emailVerified: true,
        locale: input.locale ?? null,
        createdAt: sql`NOW()`,
        updatedAt: sql`NOW()`,
      });
      await tx.insert(accounts).values({
        id: input.accountId,
        accountId: input.userId,
        providerId: "credential",
        userId: input.userId,
        password: input.passwordHash,
        createdAt: sql`NOW()`,
        updatedAt: sql`NOW()`,
      });
      return "ok" as const;
    });
  } catch (error) {
    if (error instanceof InvalidActivationTokenError) {
      return "invalid_token";
    }
    if (isUniqueConstraintViolation(error, "user_email_key")) return "email_taken";
    throw error;
  }
}
