import { drizzle, NodePgDatabase } from "drizzle-orm/node-postgres";
import { getPool } from "./pool.js";
import * as schema from "./schema.js";

export function getDb(): NodePgDatabase<typeof schema> {
  return drizzle(getPool(), { schema });
}
