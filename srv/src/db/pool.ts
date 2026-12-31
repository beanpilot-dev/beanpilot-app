import pg from "pg";
import { config } from "../config.js";

let pool: pg.Pool | null = null;

const requiredTables = [
  "user",
  "session",
  "account",
  "verification",
  "activation_tokens",
  "invite_requests",
  "workspaces",
  "workspace_members",
  "standalone_bindings",
  "personal_model_credentials",
  "model_selections",
  "guide_publications",
  "conversations",
  "conversation_messages",
  "conversation_context",
  "agent_runs",
  "agent_run_activities",
  "agent_run_tool_details",
  "usage_events",
  "github_identities",
  "github_installations",
  "github_repositories",
  "onboarding_sessions",
  "workspace_ledger_configs",
  "ledger_setup_attempts",
  "mcp_connections",
  "mcp_developer_tokens",
  "mcp_proposals",
  "mcp_operations",
  "workspace_activity",
  "oauthClient",
  "oauthResource",
  "oauthClientResource",
  "oauthRefreshToken",
  "oauthAccessToken",
  "oauthConsent",
  "oauthClientAssertion",
  "jwks",
];
export const latestMigrationCreatedAt = 1799193600000;
const requiredColumns: Record<string, string[]> = {
  workspaces: ["storage_kind", "management_version", "management_enabled", "management_preview_hash", "management_preview_expires_at"],
  workspace_ledger_configs: ["read_revision"],
  github_identities: ["verification_id"],
  github_installations: ["authorized_github_user_id", "user_permission"],
  pending_actions: ["standalone_dispatched_at", "hosted_dispatch_state", "receipt_pending", "review_management_id", "review_kind", "review_counts"],
  agent_runs: ["after_publication"],
  conversations: ["standalone_binding_id", "hosted_binding_id"],
  personal_model_credentials: ["binding_id", "version", "envelope", "enabled"],
  guide_publications: ["id", "workspace_id", "user_id", "binding", "base_head_sha", "outcome", "commit_sha"],
  model_selections: ["binding_id", "conversation_id", "revision", "credential_version"],
  standalone_bindings: ["storage_kind", "workspace_id", "owner_user_id", "source_id", "branch", "config_version"],
  mcp_connections: ["workspace_id", "user_id", "repository_id", "standalone_source_id", "branch", "config_revision"],
  mcp_proposals: ["payload_storage", "encrypted_payload", "review_management_id", "review_kind", "review_counts", "review_issuer"],
  jwks: ["id", "publicKey", "privateKey", "createdAt", "expiresAt", "alg", "crv"],
  oauthClientResource: ["id", "clientId", "resourceId", "metadata", "createdAt"],
};
// Better Auth's PostgreSQL SQL adapter stores string[] values as JSON arrays.
const requiredAuthJsonArrays: Record<string, string[]> = {
  oauthClient: ["scopes", "clientCredentialsScopes", "contacts", "redirectUris", "postLogoutRedirectUris", "grantTypes", "responseTypes"],
  oauthResource: ["allowedScopes"],
  oauthRefreshToken: ["resources", "requestedUserInfoClaims", "scopes"],
  oauthAccessToken: ["resources", "requestedUserInfoClaims", "scopes"],
  oauthConsent: ["resources", "requestedUserInfoClaims", "scopes"],
};

export function getPool(): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({ connectionString: config.databaseUrl });
  }
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

export function assertDatabaseUrlConfigured(): void {
  if (!process.env.DATABASE_URL || process.env.DATABASE_URL === "postgresql://localhost:5432/finance_agent") {
    throw new Error(
      "DATABASE_URL is not configured. Copy srv/.env.example to srv/.env and set DATABASE_URL to your PostgreSQL connection string.",
    );
  }
}

export async function checkDatabaseConnection(): Promise<void> {
  const p = getPool();

  assertDatabaseUrlConfigured();

  try {
    await p.query("SELECT 1 AS ok");
  } catch (err) {
    const reason = err instanceof Error ? err.message : "unknown connection error";
    throw new Error(`Cannot connect to PostgreSQL (${databaseConnectionLabel()}): ${reason}`);
  }
}

export async function verifyDatabaseSchema(): Promise<void> {
  const p = getPool();
  await verifyLatestDrizzleMigration(p);
  const result = await p.query<{ table_name: string }>(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
    [requiredTables],
  );
  const found = new Set(result.rows.map((row) => row.table_name));
  const missing = requiredTables.filter((tableName) => !found.has(tableName));
  if (missing.length > 0) {
    throw new Error(`Database schema is not migrated. Run "npm run db:migrate" in srv. Missing tables: ${missing.join(", ")}`);
  }
  const columns = await p.query<{ table_name: string; column_name: string; data_type: string }>(
    `SELECT table_name, column_name, data_type FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
    [[...Object.keys(requiredColumns), ...Object.keys(requiredAuthJsonArrays)]],
  );
  const foundColumns = new Set(columns.rows.map((row) => `${row.table_name}.${row.column_name}`));
  const missingColumns = Object.entries(requiredColumns).flatMap(([table, fields]) =>
    fields.map((field) => `${table}.${field}`).filter((field) => !foundColumns.has(field)),
  );
  if (missingColumns.length > 0) {
    throw new Error(`Database schema is not migrated. Run "npm run db:migrate" in srv. Missing required columns: ${missingColumns.join(", ")}`);
  }
  const columnTypes = new Map(columns.rows.map((row) => [`${row.table_name}.${row.column_name}`, row.data_type]));
  const incompatibleArrays = Object.entries(requiredAuthJsonArrays).flatMap(([table, fields]) =>
    fields.map((field) => `${table}.${field}`).filter((field) => columnTypes.get(field) !== "jsonb"),
  );
  if (incompatibleArrays.length > 0) {
    throw new Error(`Database schema is not migrated. Run "npm run db:migrate" in srv. Authentication arrays must use jsonb: ${incompatibleArrays.join(", ")}`);
  }
}

async function verifyLatestDrizzleMigration(p: pg.Pool): Promise<void> {
  const migrationTable = await p.query<{ exists: boolean }>(
    `SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS exists`,
  );
  if (!migrationTable.rows[0]?.exists) {
    throw new Error(`Database schema is not migrated. Run "npm run db:migrate" in srv. Missing Drizzle migration journal.`);
  }

  const latest = await p.query<{ created_at: string | number }>(
    `SELECT created_at
     FROM drizzle.__drizzle_migrations
     ORDER BY created_at DESC
     LIMIT 1`,
  );
  const latestAppliedAt = Number(latest.rows[0]?.created_at ?? 0);
  if (!Number.isFinite(latestAppliedAt) || latestAppliedAt < latestMigrationCreatedAt) {
    throw new Error(
      `Database schema is not migrated. Run "npm run db:migrate" in srv. Latest migration timestamp: ${latest.rows[0]?.created_at ?? "none"}.`,
    );
  }
}

function databaseConnectionLabel(): string {
  try {
    const parsed = new URL(config.databaseUrl);
    return `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}/${parsed.pathname.replace(/^\//, "")}`;
  } catch {
    return "configured database";
  }
}
