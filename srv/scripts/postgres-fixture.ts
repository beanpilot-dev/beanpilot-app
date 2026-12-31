/** A single disposable database for a standalone integration-test process. */
import { randomBytes } from "node:crypto";
import pg from "pg";

type Resources = {
  app?: { close(): Promise<void> } | null;
  closePool?: (() => Promise<void>) | null;
  testPool?: pg.Pool | null;
  removeFiles?: () => Promise<void>;
};

function sqlState(error: unknown): string {
  return error instanceof pg.DatabaseError && /^[A-Z0-9]{5}$/.test(error.code ?? "")
    ? ` (${error.code})`
    : "";
}

export function parsePostgresAdminUrl(value: string): URL {
  // The URL constructor attaches the original input, including credentials, to errors.
  const url = URL.parse(value);
  if (!url || (url.protocol !== "postgres:" && url.protocol !== "postgresql:")) {
    throw new Error("Invalid PostgreSQL fixture URL");
  }
  return url;
}

export function postgresFixture(adminUrl: string, prefix: string) {
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(prefix)) throw new Error("Invalid test database prefix");
  const name = `${prefix}_${randomBytes(10).toString("hex")}`;
  const admin = new pg.Pool({ connectionString: adminUrl });
  let created = false;

  return {
    async create(): Promise<URL> {
      try {
        const target = parsePostgresAdminUrl(adminUrl);
        target.pathname = "/" + name;
        // Opaque URLs can silently ignore pathname assignments.
        if (target.pathname !== "/" + name) throw new Error("Invalid test database path");
        await admin.query(`CREATE DATABASE "${name}"`);
        created = true;
        return target;
      } catch (error) {
        throw new Error("Test database creation failed" + sqlState(error));
      }
    },

    async close({ app, closePool, testPool, removeFiles }: Resources) {
      // Pool.end() may resolve before idle sockets disconnect. A normal DROP waits
      // for them and still fails if a client is genuinely holding the database.
      for (const [resource, release] of [
        ["app", () => app?.close()],
        ["pool", closePool],
        ["test pool", () => testPool?.end()],
        ["database", () => created && admin.query(`DROP DATABASE "${name}"`)],
        ["admin", () => admin.end()],
        ["fixture files", removeFiles],
      ] as const) {
        try {
          await release?.();
        } catch (error) {
          // Keep the original assertion failure and attempt every remaining step.
          console.error("Test cleanup failed", resource + sqlState(error));
          process.exitCode = 1;
        }
      }
    },
  };
}
