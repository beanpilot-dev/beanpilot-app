import { createHash } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { and, eq, isNull } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { config } from "../config.js";
import { verifyDeploymentDatabase } from "./standalone.js";
import { checkDatabaseConnection, closePool, getPool, verifyDatabaseSchema } from "./pool.js";
import { getDb } from "./drizzle.js";
import { accounts, conversations, users, workspaces, workspaceMembers } from "./schema.js";

export async function seedDevelopmentDatabase(): Promise<void> {
  if (config.standalone || config.demo || process.env.NODE_ENV !== "development") return;
  const password = process.env.BEANPILOT_DEV_SEED_PASSWORD;
  if (!password) return;
  if (password.length < 12 || password.length > 128) throw new Error("Invalid development seed settings");
  await checkDatabaseConnection();
  await verifyDatabaseSchema();
  await verifyDeploymentDatabase();
  getPool();
  await seedTestUser(password);
}

async function seedTestUser(password: string): Promise<void> {
  const db = getDb();
  const existing = await db.query.users.findFirst({
    columns: { id: true },
    where: eq(users.email, "test@example.com"),
  });
  if (existing) return;

  const userId = uuid().replace(/-/g, "");
  const hash = await hashPassword(password);

  await db.insert(users).values({
    id: userId,
    name: "Test User",
    email: "test@example.com",
    emailVerified: true,
  });

  await db.insert(accounts).values({
    id: uuid().replace(/-/g, ""),
    accountId: "test@example.com",
    providerId: "credential",
    userId,
    password: hash,
  });

  const workspaceId = createHash("md5").update(`${userId}:default-workspace`).digest("hex");
  const membershipId = createHash("md5").update(`${userId}:owner-membership`).digest("hex");

  await db
    .insert(workspaces)
    .values({ id: workspaceId, name: "Test User's Workspace" })
    .onConflictDoNothing({ target: workspaces.id });

  await db
    .insert(workspaceMembers)
    .values({ id: membershipId, workspaceId, userId, role: "owner" })
    .onConflictDoNothing();

  await db
    .update(conversations)
    .set({ userId })
    .where(eq(conversations.userId, "default"));
  await db
    .update(conversations)
    .set({ workspaceId })
    .where(and(eq(conversations.userId, userId), isNull(conversations.workspaceId)));
}

if (isDirectInvocation()) {
  seedDevelopmentDatabase()
    .then(async () => {
      console.log("[seed] Development seed complete.");
      await closePool();
    })
    .catch(async () => {
      console.error("[seed] Development seed failed.");
      await closePool();
      process.exit(1);
    });
}

function isDirectInvocation(): boolean {
  const entrypoint = process.argv[1] ?? "";
  return entrypoint.endsWith("/src/db/seed.ts") || entrypoint.endsWith("/dist/db/seed.js");
}
