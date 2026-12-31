/** Real PostgreSQL migrations and application auth, isolated from dev/prod. */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

const adminUrl = process.env.MCP_SCHEMA_TEST_ADMIN_URL;
if (!adminUrl) throw new Error("MCP_SCHEMA_TEST_ADMIN_URL required; refusing application database");
const scenario = process.argv[2];
assert.ok(scenario === "fresh" || scenario === "upgrade", "Expected fresh or upgrade scenario");
const admin = new pg.Pool({ connectionString: adminUrl });
const database = `mcp_schema_${process.pid}_${randomBytes(5).toString("hex")}`;
const origin = "https://mcp-schema.example.test";
let created = false;
let fixturePool: pg.Pool | undefined;
let closePool: (() => Promise<void>) | undefined;
let migrationFolder: string | undefined;
let step = "create_fixture_database";
const legacyConversation = (directory: string | null) => createHash("sha256").update(JSON.stringify([
  directory ? "github:v1" : "github:v2", "legacy-user", "legacy-workspace", "42", "books/main",
  "账本/file.bean", ...(directory ? [directory + "/main.bean", directory] : []),
])).digest("hex");
const legacySnapshots = new Map<string, unknown>();
try {
  await admin.query(`CREATE DATABASE "${database}"`);
  created = true;
  const target = new URL(adminUrl);
  target.pathname = `/${database}`;
  // Keep the simulated legacy reader from stalling a regressed migration.
  target.searchParams.set("options", "-c lock_timeout=3s");
  Object.assign(process.env, {
    DATABASE_URL: target.toString(), BETTER_AUTH_URL: origin, FRONTEND_URL: origin,
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), ALLOW_OPEN_REGISTRATION: "true",
    MCP_ENABLED: "true", MCP_PUBLIC_BASE_URL: `${origin}/api/mcp`,
  });
  fixturePool = new pg.Pool({ connectionString: target.toString() });
  const poolModule = await import("../src/db/pool.js");
  closePool = poolModule.closePool;
  const { migrateDatabase } = await import("../src/db/migrate.js");
  const newMigration = await readFile("drizzle/0016_mcp_oauth_postgres_schema.sql", "utf8");
  const { entries } = JSON.parse(await readFile("drizzle/meta/_journal.json", "utf8"));
  if (scenario === "upgrade") {
    migrationFolder = await mkdtemp(join(tmpdir(), "beanpilot-mcp-migrations-"));
    await cp("drizzle", migrationFolder, { recursive: true });
    const journalPath = join(migrationFolder, "meta/_journal.json");
    const journal = JSON.parse(await readFile(journalPath, "utf8"));
    journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < 16);
    await writeFile(journalPath, JSON.stringify(journal));
    await migrate(drizzle(fixturePool), { migrationsFolder: migrationFolder });
    await fixturePool.query(`INSERT INTO "oauthClient" (id,"clientId","redirectUris",scopes) VALUES ('legacy-client-row','legacy-client',ARRAY['https://client.example.test/callback'],ARRAY['ledger:read','offline_access']);
      INSERT INTO "oauthResource" (id,identifier,name,"allowedScopes") VALUES ('legacy-resource-row','https://resource.example.test/api/mcp','Fixture',ARRAY['ledger:read']);
      INSERT INTO "oauthClientResource" ("clientId","resourceId",metadata) VALUES ('legacy-client','legacy-resource-row','{"fixture":true}');`);
    await fixturePool.query(`INSERT INTO "user" (id,name,email) VALUES ('legacy-user','Fixture','legacy@example.test')`);
    await fixturePool.query("INSERT INTO workspaces (id,name) VALUES ('legacy-workspace','Fixture')");
    await fixturePool.query(`
      INSERT INTO github_installations (id,workspace_id) VALUES ('legacy-installation','legacy-workspace');
      INSERT INTO github_repositories (id,installation_id,workspace_id,repo_id,full_name,owner)
        VALUES ('legacy-repository','legacy-installation','legacy-workspace',42,'fixture/legacy','fixture');
      INSERT INTO mcp_connections (id,user_id,workspace_id,repository_id,branch,config_revision,resource)
        VALUES ('legacy-connection','legacy-user','legacy-workspace','legacy-repository','main','v1','legacy-resource');
      INSERT INTO mcp_developer_tokens (id,connection_id,token_hash,token_prefix,scopes,expires_at)
        VALUES ('legacy-developer','legacy-connection','fixture-hash','fixture-prefix',ARRAY['ledger:read'],NOW()+INTERVAL '1 day');
    `);
    for (const table of ["oauthRefreshToken", "oauthAccessToken", "oauthConsent"]) {
      for (const [index, resources] of [null, [], ["https://resource.example.test/api/mcp"]].entries()) {
        const values = [`legacy-${index}`, "legacy-client", "legacy-user", resources, ["ledger:read"], index === 0 ? null : index === 1 ? [] : ["name"]];
        const tokenColumn = table === "oauthConsent" ? "" : ",token,\"expiresAt\"";
        const tokenValues = table === "oauthConsent" ? "" : ",$7,NOW()+INTERVAL '1 day'";
        if (table !== "oauthConsent") values.push(`fixture-legacy-token-${index}`);
        await fixturePool.query(`INSERT INTO "${table}" (id,"clientId","userId",resources,scopes,"requestedUserInfoClaims"${tokenColumn})
          VALUES ($1,$2,$3,$4,$5,$6${tokenValues})`, values);
      }
      if (table !== "oauthConsent") await fixturePool.query(`UPDATE "${table}" SET revoked=NOW() WHERE id='legacy-0'`);
      if (table === "oauthRefreshToken") await fixturePool.query(`UPDATE "oauthRefreshToken"
        SET "rotatedAt"=NOW(),"rotationReplayResponse"='fixture-replay',"rotationReplayExpiresAt"=NOW()+INTERVAL '30 seconds'
        WHERE id='legacy-1'`);
      legacySnapshots.set(table, (await fixturePool.query(`SELECT to_jsonb(row) AS snapshot FROM "${table}" AS row ORDER BY id`)).rows);
    }
    await assert.rejects(poolModule.verifyDatabaseSchema(), /Latest migration timestamp/);
    // Pause on the last release with per-recipient preferences. An upgrade
    // must discard grants without losing evidence of earlier publication.
    journal.entries = entries.filter((entry: { idx: number }) => entry.idx <= 24);
    await writeFile(journalPath, JSON.stringify(journal));
    await migrate(drizzle(fixturePool), { migrationsFolder: migrationFolder });
    await fixturePool.query(`INSERT INTO workspace_members (id,workspace_id,user_id,role)
        VALUES ('legacy-member','legacy-workspace','legacy-user','owner');
      INSERT INTO ledger_guide_consents (workspace_id,user_id,binding,model_id,digest)
        VALUES ('legacy-workspace','legacy-user','binding','target','digest');
      INSERT INTO conversations (id,user_id,workspace_id,name,tag)
        VALUES ('legacy-chat','legacy-user','legacy-workspace','Old conversation','old');
      INSERT INTO conversation_messages (id,conversation_id,sequence,role,content,blocks)
        VALUES ('legacy-message','legacy-chat',1,'user','old-body','[]');
      INSERT INTO guide_publications (id,workspace_id,user_id,binding,base_head_sha,outcome,commit_sha)
        VALUES (gen_random_uuid(),'legacy-workspace','legacy-user','binding','before','succeeded','after')`);
    await assert.rejects(poolModule.verifyDatabaseSchema(), /Latest migration timestamp/);
    journal.entries = entries.filter((entry: { idx: number }) => entry.idx <= 26);
    await writeFile(journalPath, JSON.stringify(journal));
    await migrate(drizzle(fixturePool), { migrationsFolder: migrationFolder });
    await fixturePool.query(`
      UPDATE github_repositories SET default_branch='books/main' WHERE id='legacy-repository';
      UPDATE github_installations SET target_type='User', github_account_id=771 WHERE id='legacy-installation';
      INSERT INTO github_identities(id,user_id,github_user_id,login) VALUES ('actor','legacy-user',771,'fixture');
      INSERT INTO workspace_ledger_configs(workspace_id,repository_id,setup_status,validation_status,
        beancount_entry_path,sidecar_main_path,sidecar_write_dir,validated_head_sha,updated_at)
      VALUES ('legacy-workspace','legacy-repository','completed','valid','账本/file.bean',
        'books/inc/main.bean','books/inc',repeat('a',40),'2026-03-01 01:02:03.123456+00');
      INSERT INTO mcp_connections (id,user_id,workspace_id,repository_id,branch,config_revision,resource)
        VALUES ('other-branch','legacy-user','legacy-workspace','legacy-repository','audit',
          '2026-03-01T01:02:03.123Z:'||repeat('a',40),'legacy-other');`);
    await fixturePool.query(`INSERT INTO conversations (id,user_id,workspace_id,name,hosted_binding_id)
      VALUES ('matched','legacy-user','legacy-workspace','Fixture',$1),
        ('different','legacy-user','legacy-workspace','Fixture',$2)`,
      [legacyConversation("books/inc"), legacyConversation("other")]);

    step = "retire_history";
    journal.entries = entries.filter((entry: { idx: number }) => entry.idx <= 28);
    await writeFile(journalPath, JSON.stringify(journal));
    await migrate(drizzle(fixturePool), { migrationsFolder: migrationFolder });
    await assert.rejects(poolModule.verifyDatabaseSchema(), /Latest migration timestamp/);
    await verifyHistoryGuards(fixturePool, migrateDatabase);
  }
  step = "migrate_database";
  await migrateDatabase();
  await poolModule.verifyDatabaseSchema();
  const migrationCount = (await fixturePool.query("SELECT COUNT(*)::int AS count FROM drizzle.__drizzle_migrations")).rows[0].count;
  assert.equal(migrationCount, entries.length);
  assert.equal((await fixturePool.query("SELECT to_regclass('public.history') AS legacy")).rows[0].legacy, null);
  // A previous manual retirement must also be safe when this migration runs.
  await fixturePool.query(await readFile("drizzle/0029_retire_history.sql", "utf8"));
  assert.equal((await fixturePool.query("SELECT to_regclass('public.ledger_guide_consents') AS grants")).rows[0].grants, null);
  const receipts = await fixturePool.query("SELECT outcome,commit_sha FROM guide_publications");
  assert.deepEqual(receipts.rows, scenario === "upgrade" ? [{ outcome: "succeeded", commit_sha: "after" }] : []);
  assert.equal((await fixturePool.query("SELECT 1 FROM standalone_bindings")).rowCount, 0);
  await assert.rejects(fixturePool.query(
    "INSERT INTO workspaces (id,name,storage_kind) VALUES ('invalid','Fixture','unknown')",
  ), { code: "23514" });
  await migrateDatabase();
  assert.equal((await fixturePool.query("SELECT COUNT(*)::int AS count FROM drizzle.__drizzle_migrations")).rows[0].count, migrationCount);
  if (scenario === "upgrade") {
    assert.deepEqual((await fixturePool.query(`SELECT id FROM conversation_messages
      WHERE conversation_id='matched' ORDER BY sequence`)).rows.map(row => row.id),
      ["trigger", "final", "receipt", "later-trigger", "later-final"]);
    assert.equal((await fixturePool.query("SELECT FROM agent_runs WHERE conversation_id='matched'")).rowCount, 2);
    assert.equal((await fixturePool.query(
      "SELECT storage_kind FROM workspaces WHERE id='legacy-workspace'",
    )).rows[0].storage_kind, "github");
    assert.deepEqual((await fixturePool.query(`
      SELECT c.hosted_binding_id,c.tag,m.content FROM conversations c
      JOIN conversation_messages m ON m.conversation_id=c.id WHERE c.id='legacy-chat'`)).rows,
      [{ hosted_binding_id: null, tag: "old", content: "old-body" }]);
    const preserved = await fixturePool.query(`
      SELECT c.id,c.hosted_binding_id FROM conversations c WHERE c.id IN ('matched','different') ORDER BY c.id`);
    assert.deepEqual(preserved.rows, [
      { id: "different", hosted_binding_id: legacyConversation("other") },
      { id: "matched", hosted_binding_id: legacyConversation(null) },
    ]);
    const access = await fixturePool.query(`
      SELECT w.management_enabled,i.authorized_github_user_id,c.branch,c.status,l.read_revision=c.config_revision AS preserved
      FROM workspaces w JOIN github_installations i ON i.workspace_id=w.id
      JOIN workspace_ledger_configs l ON l.workspace_id=w.id JOIN mcp_connections c ON c.workspace_id=w.id
      WHERE c.id='other-branch'`);
    assert.deepEqual(access.rows, [{ management_enabled: false, authorized_github_user_id: "771",
      branch: "audit", status: "active", preserved: true }]);
    const legacyBinding = await fixturePool.query(`
      SELECT c.repository_id,c.standalone_source_id,c.branch,c.config_revision,c.status,t.scopes,t.revoked_at
      FROM mcp_connections c JOIN mcp_developer_tokens t ON t.connection_id=c.id
      WHERE c.id='legacy-connection' AND t.id='legacy-developer'
    `);
    assert.deepEqual(legacyBinding.rows, [{
      repository_id: "legacy-repository", standalone_source_id: null, branch: "main", config_revision: "v1",
      status: "active", scopes: ["ledger:read"], revoked_at: null,
    }]);
    await assert.rejects(fixturePool.query("UPDATE mcp_connections SET repository_id=NULL"), { code: "23514" });
    await assert.rejects(fixturePool.query("UPDATE mcp_connections SET standalone_source_id='other'"), { code: "23514" });
    await assert.rejects(fixturePool.query("UPDATE mcp_connections SET repository_id='missing'"), { code: "23503" });
    const linkBefore = (await fixturePool.query('SELECT id,"resourceId",metadata FROM "oauthClientResource"')).rows[0];
    assert.ok(linkBefore.id);
    assert.equal(linkBefore.resourceId, "https://resource.example.test/api/mcp");
    assert.deepEqual(linkBefore.metadata, { fixture: true });
    const legacyClient = (await fixturePool.query('SELECT scopes,"redirectUris","clientCredentialsScopes" FROM "oauthClient" WHERE id=\'legacy-client-row\'')).rows[0];
    assert.deepEqual(legacyClient.scopes, ["ledger:read", "offline_access"]);
    assert.deepEqual(legacyClient.redirectUris, ["https://client.example.test/callback"]);
    assert.deepEqual(legacyClient.clientCredentialsScopes, []);
    for (const [table, snapshot] of legacySnapshots) {
      assert.deepEqual((await fixturePool.query(`SELECT to_jsonb(row) AS snapshot FROM "${table}" AS row ORDER BY id`)).rows, snapshot,
        "Migration must preserve existing token/consent values, including NULL and empty arrays");
    }
    // Also prove an accidental direct replay cannot rebind links or IDs.
    await fixturePool.query(newMigration);
    assert.deepEqual((await fixturePool.query('SELECT id,"resourceId",metadata FROM "oauthClientResource"')).rows[0], linkBefore);
    for (const [table, snapshot] of legacySnapshots) {
      assert.deepEqual((await fixturePool.query(`SELECT to_jsonb(row) AS snapshot FROM "${table}" AS row ORDER BY id`)).rows, snapshot);
    }
    await assert.rejects(fixturePool.query(`INSERT INTO "oauthClientResource" ("clientId","resourceId") VALUES ('legacy-client','https://resource.example.test/api/mcp')`), { code: "23505" });
    await fixturePool.query(`DELETE FROM "oauthResource" WHERE id='legacy-resource-row'`);
    assert.equal((await fixturePool.query('SELECT COUNT(*)::int AS count FROM "oauthClientResource"')).rows[0].count, 0);
  }

  step = "workspace_storage";
  const { ensureDefaultWorkspace, requireOwnerWorkspace } = await import("../src/db/workspaces.js");
  await fixturePool.query(`INSERT INTO "user" (id,name,email) VALUES ('visitor','Fixture','visitor@example.invalid')`);
  const guest = await ensureDefaultWorkspace("visitor", "Fixture", "visitor@example.invalid", "ephemeral");
  assert.equal(guest.integration_status, "ready");
  assert.equal(guest.storage_kind, "ephemeral");
  await assert.rejects(ensureDefaultWorkspace("visitor", "Fixture", "visitor@example.invalid"), /Default workspace/);
  assert.equal((await requireOwnerWorkspace("visitor")).storage_kind, "ephemeral");

  step = "startup_schema_drift";
  // Journal checks alone must not accept a damaged schema, even with MCP off.
  const { config } = await import("../src/config.js");
  Object.assign(config, { mcpEnabled: false });
  await fixturePool.query("ALTER TABLE workspaces RENAME COLUMN storage_kind TO missing_kind");
  await assert.rejects(poolModule.verifyDatabaseSchema(), /Missing required columns: workspaces.storage_kind/);
  await fixturePool.query("ALTER TABLE workspaces RENAME COLUMN missing_kind TO storage_kind");
  await fixturePool.query("ALTER TABLE standalone_bindings RENAME COLUMN config_version TO missing_version");
  await assert.rejects(poolModule.verifyDatabaseSchema(), /Missing required columns: standalone_bindings.config_version/);
  await fixturePool.query("ALTER TABLE standalone_bindings RENAME COLUMN missing_version TO config_version");
  await fixturePool.query("ALTER TABLE mcp_connections RENAME COLUMN standalone_source_id TO missing_source");
  await assert.rejects(poolModule.verifyDatabaseSchema(), /Missing required columns: mcp_connections.standalone_source_id/);
  await fixturePool.query("ALTER TABLE mcp_connections RENAME COLUMN missing_source TO standalone_source_id");
  await fixturePool.query('ALTER TABLE "oauthClientResource" RENAME COLUMN id TO missing_id');
  await assert.rejects(poolModule.verifyDatabaseSchema(), /Missing required columns: oauthClientResource.id/);
  await assert.rejects(migrateDatabase(), /Missing required columns: oauthClientResource.id/);
  await fixturePool.query('ALTER TABLE "oauthClientResource" RENAME COLUMN missing_id TO id');
  await fixturePool.query('ALTER TABLE jwks RENAME TO missing_jwks');
  await assert.rejects(poolModule.verifyDatabaseSchema(), /Missing tables: jwks/);
  await fixturePool.query('ALTER TABLE missing_jwks RENAME TO jwks');
  await fixturePool.query('ALTER TABLE "oauthResource" ALTER COLUMN "allowedScopes" TYPE text USING "allowedScopes"::text');
  await assert.rejects(poolModule.verifyDatabaseSchema(), /Authentication arrays must use jsonb: oauthResource.allowedScopes/);
  await fixturePool.query('ALTER TABLE "oauthResource" ALTER COLUMN "allowedScopes" TYPE jsonb USING "allowedScopes"::jsonb');
  Object.assign(config, { mcpEnabled: true });
  assert.equal(config.mcpOAuthEnabled, true);
  await poolModule.verifyDatabaseSchema();

  step = "anonymous_session";
  const { auth } = await import("../src/lib/auth.js");
  assert.equal(await auth.api.getSession({ headers: new Headers() }), null);
  const password = randomBytes(24).toString("hex");
  step = "browser_signup";
  const signup = await auth.handler(new Request(`${origin}/api/auth/sign-up/email`, {
    method: "POST", headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ name: "Schema fixture", email: "fixture@example.test", password }),
  }));
  assert.equal(signup.status, 200, "HTTPS signup must work with PostgreSQL OAuth plugins enabled");
  const cookie = signup.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
  assert.ok(cookie);
  const headers = new Headers({ cookie, origin });
  const session = await auth.api.getSession({ headers });
  assert.ok(session?.user.id, "Browser session must remain usable");
  step = "jwt_keys";
  const keys = await auth.handler(new Request(`${origin}/api/auth/jwks`));
  assert.equal(keys.status, 200);
  assert.ok((await keys.json()).keys.length > 0, "JWT provider must persist and serve keys");
  assert.ok((await fixturePool.query("SELECT COUNT(*)::int AS count FROM jwks")).rows[0].count > 0);
  step = "oauth_client";
  const client = await auth.api.adminCreateOAuthClient({ headers, body: {
    redirect_uris: ["https://client.example.test/callback"], client_name: "Schema fixture",
    grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
    token_endpoint_auth_method: "none", scope: "ledger:read", require_pkce: true,
  } });
  const identifier = `${origin}/api/mcp/c/fixture`;
  step = "oauth_resource";
  await auth.api.adminCreateOAuthResource({ headers, body: { identifier, name: "Schema fixture", allowedScopes: ["ledger:read"] } });
  step = "oauth_link";
  await auth.api.adminLinkClientResource({ headers, params: { identifier, client_id: client.client_id } });
  const link = (await fixturePool.query('SELECT id,"resourceId" FROM "oauthClientResource" WHERE "clientId"=$1 AND "resourceId"=$2', [client.client_id, identifier])).rows[0];
  step = "oauth_link_row_id";
  assert.ok(link?.id);
  step = "oauth_link_identifier";
  assert.equal(link.resourceId, identifier);
  step = "oauth_revocation";
  await fixturePool.query(`INSERT INTO workspaces (id,name) VALUES ('fixture-workspace','Fixture');
    INSERT INTO github_installations (id,workspace_id) VALUES ('fixture-installation','fixture-workspace');
    INSERT INTO github_repositories (id,installation_id,workspace_id,repo_id,full_name,owner)
      VALUES ('fixture-repository','fixture-installation','fixture-workspace',1,'fixture/repository','fixture');`);
  const { createMcpConnection, revokeMcpConnection } = await import("../src/db/mcp-connections.js");
  await createMcpConnection({ id: "fixture-connection", userId: session.user.id, workspaceId: "fixture-workspace",
    repositoryId: "fixture-repository", branch: "main", configRevision: "fixture", resource: identifier });
  const context = await auth.$context;
  if (scenario === "upgrade") {
    const stored = await context.adapter.findMany<{ resources: string[] | null; scopes: string[] }>({
      model: "oauthRefreshToken", where: [{ field: "clientId", value: "legacy-client" }],
    });
    assert.equal(stored.length, 3);
    assert.ok(stored.every((row) => Array.isArray(row.scopes)));
    assert.ok(stored.some((row) => row.resources === null));
    assert.ok(stored.some((row) => Array.isArray(row.resources) && row.resources.length === 0));
    assert.ok(stored.some((row) => Array.isArray(row.resources) && row.resources.length === 1));
  }
  for (const model of ["oauthRefreshToken", "oauthAccessToken"]) {
    await context.adapter.create({ model, data: {
      token: randomBytes(32).toString("hex"), clientId: client.client_id, userId: session.user.id,
      sessionId: session.session.id, resources: [identifier], scopes: ["ledger:read"],
      createdAt: new Date(), expiresAt: new Date(Date.now() + 60_000),
    } });
    await context.adapter.create({ model, data: {
      token: randomBytes(32).toString("hex"), clientId: client.client_id, userId: session.user.id,
      sessionId: session.session.id, resources: [`${origin}/api/mcp`], scopes: ["ledger:read"],
      createdAt: new Date(), expiresAt: new Date(Date.now() + 60_000),
    } });
  }
  assert.equal(await revokeMcpConnection("fixture-connection", session.user.id), true);
  for (const table of ["oauthRefreshToken", "oauthAccessToken"]) {
    const counts: { revoked: number; active: number } = (await fixturePool.query(`SELECT COUNT(*) FILTER (WHERE revoked IS NOT NULL)::int AS revoked,
      COUNT(*) FILTER (WHERE revoked IS NULL)::int AS active FROM "${table}" WHERE "clientId"=$1`, [client.client_id])).rows[0];
    assert.deepEqual(counts, { revoked: 1, active: 1 }, "Revocation must only affect matching resource audiences");
  }
  assert.equal((await fixturePool.query('SELECT disabled FROM "oauthResource" WHERE identifier=$1', [identifier])).rows[0].disabled, true);
  assert.ok((await auth.api.getSession({ headers }))?.user.id, "OAuth revocation must preserve browser authentication");
  console.log(JSON.stringify({ scenario, status: "passed", migrations: migrationCount,
    checks: "migration replay and gate, startup drift, credential preservation, browser auth, JWKS, provider linking and token revocation" }));
} catch (error) {
  // Assertion failures must not dump auth responses, tokens, or SQL parameters.
  const dbError = error as { code?: string; routine?: string; column?: string };
  console.error(JSON.stringify({ scenario, step, status: "failed", error_type: error instanceof Error ? error.name : "UnknownError", code: dbError.code, routine: dbError.routine, column: dbError.column, invalid_json: error instanceof Error && /json/i.test(error.message) }));
  process.exitCode = 1;
} finally {
  await closePool?.();
  await fixturePool?.end();
  try {
    if (created) await admin.query(`DROP DATABASE "${database}"`);
  } finally {
    await admin.end();
    if (migrationFolder) await rm(migrationFolder, { recursive: true, force: true });
  }
}

// Only the disposable upgrade database can exercise a DROP in the public schema.
async function verifyHistoryGuards(pool: pg.Pool, migrateDatabase: () => Promise<void>) {
  await pool.query(`
    INSERT INTO conversation_messages (id,conversation_id,sequence,role,content) VALUES
      ('trigger','matched',1,'user','first'), ('final','matched',2,'assistant','reply'),
      ('receipt','matched',3,'system','approved'),
      ('later-trigger','matched',4,'user','later'), ('later-final','matched',5,'assistant','new reply');
    INSERT INTO agent_runs (id,conversation_id,triggering_message_id,final_assistant_message_id,status,client_request_id)
      VALUES ('original-run','matched','trigger','final','succeeded','original'),
             ('newer-run','matched','later-trigger','later-final','succeeded','newer');
    INSERT INTO history (conversation_id,messages_json,last_client_request_id)
      VALUES ('matched','[{"role":"user","content":"first"},{"role":"assistant","content":"unmatched"}]','original');
  `);
  const blocked = async (code: string) => {
    await assert.rejects(migrateDatabase(), (error: unknown) =>
      error instanceof Error && (error.cause as { code?: string })?.code === code);
    assert.equal((await pool.query("SELECT FROM history")).rowCount, 1);
    assert.equal((await pool.query("SELECT FROM drizzle.__drizzle_migrations")).rowCount, 29);
  };
  await blocked("P0001");
  await pool.query(`UPDATE history SET messages_json = jsonb_set(
    jsonb_set(messages_json, '{1,content}', '"reply"'), '{1,unknown}', 'true')`);
  await blocked("P0001");
  await pool.query(`UPDATE history SET messages_json = messages_json #- '{1,unknown}';
    CREATE VIEW legacy_consumer AS SELECT conversation_id FROM history`);
  await blocked("2BP01");
  await pool.query("DROP VIEW legacy_consumer");
  const reader = await pool.connect();
  try {
    await reader.query("BEGIN; SELECT FROM history");
    await blocked("55P03");
  } finally {
    await reader.query("ROLLBACK");
    reader.release();
  }
}
