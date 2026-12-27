/** Isolated PostgreSQL integration check; never uses the application database. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import Fastify from 'fastify';
const adminUrl = process.env.MCP_CONNECTION_TEST_ADMIN_URL;
if (!adminUrl) throw new Error('MCP_CONNECTION_TEST_ADMIN_URL required; refusing application database');
const admin = new pg.Pool({ connectionString: adminUrl });
const name = `mcp_connection_test_${process.pid}_${randomBytes(5).toString('hex')}`;
let pool: pg.Pool | undefined;
let closePool: (() => Promise<void>) | undefined;
let app: ReturnType<typeof Fastify> | undefined;
try {
  await admin.query(`CREATE DATABASE "${name}"`);
  const target = new URL(adminUrl); target.pathname = `/${name}`;
  process.env.DATABASE_URL = target.toString();
  process.env.MCP_ENABLED = 'true';
  process.env.FRONTEND_URL = 'http://localhost:3000';
  process.env.BETTER_AUTH_URL = 'http://localhost:9000';
  process.env.BETTER_AUTH_SECRET = randomBytes(32).toString('hex');
  process.env.MCP_PUBLIC_BASE_URL = 'http://localhost:9000/api/mcp';
  pool = new pg.Pool({ connectionString: target.toString() });
  await pool.query(`
    CREATE TABLE mcp_connections (id text PRIMARY KEY, user_id text, workspace_id text, repository_id text, standalone_source_id text, branch text,
      config_revision text, resource text UNIQUE, label text, status text DEFAULT 'active', created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now(), revoked_at timestamptz, last_used_at timestamptz);
    CREATE TABLE mcp_developer_tokens (id text PRIMARY KEY, connection_id text REFERENCES mcp_connections(id) ON DELETE CASCADE,
      token_hash text UNIQUE, token_prefix text, scopes text[], created_at timestamptz DEFAULT now(), expires_at timestamptz,
      revoked_at timestamptz, last_used_at timestamptz);
    CREATE TABLE "oauthResource" (identifier text PRIMARY KEY, disabled boolean DEFAULT false, "updatedAt" timestamptz);
    CREATE TABLE "oauthRefreshToken" (id text PRIMARY KEY, resources jsonb, revoked timestamptz);
    CREATE TABLE "oauthAccessToken" (id text PRIMARY KEY, resources jsonb, revoked timestamptz);
    CREATE TABLE mcp_proposals (id text PRIMARY KEY, connection_id text);
  `);
  const db = await import('../src/db/mcp-connections.js');
  closePool = (await import('../src/db/pool.js')).closePool;
  const { auth } = await import('../src/lib/auth.js');
  // Only authentication is stubbed; actual routes, mutation checks, and database helpers run.
  Object.assign(auth.api, { getSession: async ({ headers }: { headers: Headers }) => {
    const id = headers.get('x-test-owner');
    return id ? { user: { id }, session: { id: 'test-session', userId: id } } : null;
  } });
  const { default: routes } = await import('../src/routes/mcp-connections.js');
  app = Fastify({ logger: false }); await app.register(routes);
  const row = await db.createMcpConnection({ id: 'fixture', userId: 'owner', workspaceId: 'workspace', repositoryId: 'repo', branch: 'main', configRevision: 'revision', resource: 'https://example.test/c/fixture', label: 'Original' });
  const token = await db.issueMcpDeveloperToken(row.id, ['ledger:read'], new Date(Date.now() + 60_000));
  await pool.query(`INSERT INTO "oauthResource" (identifier) VALUES ($1);`, [row.resource]);
  for (const table of ['oauthRefreshToken', 'oauthAccessToken']) await pool.query(`INSERT INTO "${table}" (id, resources) VALUES ('credential', $1::jsonb)`, [JSON.stringify([row.resource])]);
  await pool.query(`INSERT INTO mcp_proposals VALUES ('receipt', 'fixture')`);
  const headers = { 'x-test-owner': 'owner', origin: 'http://localhost:3000', cookie: 'mcp_csrf=012345678901234567890123', 'x-csrf-token': '012345678901234567890123' };
  for (const method of ['PATCH', 'DELETE'] as const) {
    const payload = method === 'PATCH' ? { label: 'Renamed' } : undefined;
    assert.equal((await app.inject({ method, url: '/mcp/connections/fixture', payload, headers: {} })).statusCode, 401);
    assert.equal((await app.inject({ method, url: '/mcp/connections/fixture', payload, headers: { ...headers, origin: 'https://untrusted.test' } })).statusCode, 403);
    assert.equal((await app.inject({ method, url: '/mcp/connections/fixture', payload, headers: { ...headers, 'x-csrf-token': 'wrong' } })).statusCode, 403);
    assert.equal((await app.inject({ method, url: '/mcp/connections/fixture', payload, headers: { ...headers, 'x-test-owner': 'other' } })).statusCode, 404);
  }
  for (const label of ['', '   ', 'x'.repeat(121), 42]) assert.equal((await app.inject({ method: 'PATCH', url: '/mcp/connections/fixture', payload: { label }, headers })).statusCode, 400);
  for (const label of ['', '   ', 'x'.repeat(121), 42]) assert.equal((await app.inject({ method: 'POST', url: '/mcp/connections', payload: { label }, headers })).statusCode, 400);
  const rename = await app.inject({ method: 'PATCH', url: '/mcp/connections/fixture', payload: { label: ' Renamed ' }, headers });
  assert.equal(rename.statusCode, 200); assert.equal(rename.json().connection.label, 'Renamed');
  const updated = await db.getMcpConnection(row.id, 'owner');
  assert.equal(updated?.branch, row.branch); assert.equal(updated?.resource, row.resource); assert.equal(updated?.configRevision, row.configRevision);
  assert.ok(await db.findMcpDeveloperToken(token.token), 'rename preserves credentials');
  assert.equal((await app.inject({ method: 'DELETE', url: '/mcp/connections/fixture', headers })).statusCode, 200);
  assert.equal(await db.getMcpConnection(row.id), null);
  assert.equal(await db.findMcpDeveloperToken(token.token), null);
  assert.equal((await db.listMcpConnections('owner')).length, 0);
  assert.equal((await pool.query('SELECT disabled FROM "oauthResource"')).rows[0].disabled, true);
  for (const table of ['oauthRefreshToken', 'oauthAccessToken']) assert.ok((await pool.query(`SELECT revoked FROM "${table}"`)).rows[0].revoked);
  assert.equal((await pool.query('SELECT count(*) FROM mcp_proposals')).rows[0].count, '1');
  assert.equal((await app.inject({ method: 'DELETE', url: '/mcp/connections/fixture', headers })).statusCode, 404);
  // Force failure in credential invalidation and verify the transaction restores the connection.
  await db.createMcpConnection({ ...row, id: 'rollback', resource: 'https://example.test/c/rollback' });
  await pool.query('DROP TABLE "oauthAccessToken"');
  await assert.rejects(() => db.revokeMcpConnection('rollback', 'owner', true));
  assert.equal((await db.getMcpConnection('rollback', 'owner'))?.status, 'active');
  console.log('PASS: owner/CSRF/origin/name validation, rename identity, deletion credentials/history and transaction rollback');
} finally {
  await app?.close(); await closePool?.(); await pool?.end();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
  } finally {
    await admin.end();
  }
}
