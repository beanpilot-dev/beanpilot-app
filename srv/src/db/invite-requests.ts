import { eq, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { getDb } from "./drizzle.js";
import { inviteRequests } from "./schema.js";

export async function inviteRequestEmailExists(email: string): Promise<boolean> {
  const db = getDb();
  const rows = await db
    .select({ id: inviteRequests.id })
    .from(inviteRequests)
    .where(eq(sql`LOWER(${inviteRequests.email})`, email.trim().toLowerCase()))
    .limit(1);
  return rows.length > 0;
}

export async function createInviteRequest(input: {
  email: string;
  gettingStarted: string;
  helpWith: string | null;
  locale: string | null;
  agreedTerms: boolean;
  betaUpdates: boolean;
}): Promise<string> {
  const db = getDb();
  const id = uuid().replace(/-/g, "");
  await db.insert(inviteRequests).values({
    id,
    email: input.email,
    gettingStarted: input.gettingStarted,
    helpWith: input.helpWith,
    locale: input.locale,
    agreedTerms: input.agreedTerms,
    betaUpdates: input.betaUpdates,
  });
  return id;
}
