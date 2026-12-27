import { migrate as runDrizzleMigrations } from "drizzle-orm/node-postgres/migrator";
import { drizzle } from "drizzle-orm/node-postgres";
import { checkDatabaseConnection, closePool, getPool, verifyDatabaseSchema } from "./pool.js";

export async function migrateDatabase(): Promise<void> {
  await checkDatabaseConnection();
  const db = drizzle(getPool());
  await runDrizzleMigrations(db, { migrationsFolder: "drizzle" });
  // Deployment must fail before replacing the app if the schema contract is
  // incomplete, including when the corresponding feature flag is disabled.
  await verifyDatabaseSchema();
}

if (isDirectInvocation()) {
  migrateDatabase()
    .then(async () => {
      console.log("[db] Drizzle migrations complete.");
      await closePool();
    })
    .catch(async (error: unknown) => {
      const reason = error instanceof Error ? error.message : "unknown migration error";
      console.error(`[db] Drizzle migration failed: ${reason}`);
      await closePool();
      process.exit(1);
    });
}

function isDirectInvocation(): boolean {
  const entrypoint = process.argv[1] ?? "";
  return entrypoint.endsWith("/src/db/migrate.ts") || entrypoint.endsWith("/dist/db/migrate.js");
}
