/** Disposable database, real provider and gateway; no tenant/ledger writes. */
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import pg from 'pg';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import Fastify, { type FastifyRequest, type FastifyReply } from 'fastify';
const adminUrl = process.env.MCP_SCHEMA_TEST_ADMIN_URL;
assert.ok(adminUrl, 'Disposable database URL required');
const admin = new pg.Pool({ connectionString: adminUrl });
const database = `cloud_setup_${process.pid}_${randomBytes(5).toString('hex')}`;
const origin = process.env.MCP_FIXTURE_ORIGIN ?? 'https://cloud-setup.example.test';
let browserServer: Server | undefined;
let closePool: (() => Promise<void>) | undefined;
let app: ReturnType<typeof Fastify> | undefined;
let step = 'setup';
const originalFetch = globalThis.fetch;
try {
  await admin.query(`CREATE DATABASE "${database}"`);
  const dbUrl = new URL(adminUrl); dbUrl.pathname = `/${database}`;
  Object.assign(process.env, { DATABASE_URL: dbUrl.toString(), BETTER_AUTH_URL: origin, FRONTEND_URL: origin,
    LEDGER_RUNTIME_SECRET: randomBytes(32).toString('hex'), MCP_PROPOSAL_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'), ALLOW_OPEN_REGISTRATION: 'true', MCP_ENABLED: 'true', MCP_PUBLIC_BASE_URL: `${origin}/api/mcp` });
  const poolModule = await import('../src/db/pool.js'); closePool = poolModule.closePool;
  await (await import('../src/db/migrate.js')).migrateDatabase();
  const pool = poolModule.getPool();
  const { auth } = await import('../src/lib/auth.js');
  const management = await import('../src/services/mcp-oauth-management.js');
  const { createMcpConnection } = await import('../src/db/mcp-connections.js');
  async function signup(name: string) {
    const password = randomBytes(24).toString('hex');
    const response = await auth.handler(new Request(`${origin}/api/auth/sign-up/email`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ name, email: `${name}@example.test`, password }) }));
    assert.equal(response.status, 200);
    const cookie = response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ');
    const session = await auth.api.getSession({ headers: new Headers({ cookie, origin }) });
    assert.ok(session); return { cookie, userId: session.user.id, password };
  }
  const owner = await signup('owner'); const other = await signup('other');
  const headers = new Headers({ cookie: owner.cookie, origin });
  await pool.query(`INSERT INTO workspaces (id,name,integration_status) VALUES ('workspace','Fixture','ready');
    INSERT INTO github_installations (id,workspace_id,installation_id,github_account_id,status,permissions,authorized_github_user_id,user_permission,last_check_status,last_checked_at)
      VALUES ('installation','workspace',31,23,'active','{"contents":"write"}',23,'write','healthy',now());
    INSERT INTO github_repositories (id,installation_id,workspace_id,repo_id,full_name,owner,enabled_status,default_branch)
      VALUES ('repository','installation','workspace',1,'fixture/ledger','fixture','enabled','main');
    INSERT INTO workspace_ledger_configs(workspace_id,repository_id,setup_status,validation_status,beancount_entry_path,sidecar_main_path,sidecar_write_dir,read_revision)
      VALUES ('workspace','repository','completed','valid','main.bean','agent_inc/main.bean','agent_inc','fixture');
    UPDATE workspaces SET management_enabled=true WHERE id='workspace'`);
  await pool.query("INSERT INTO workspace_members (id,workspace_id,user_id,role) VALUES ('member','workspace',$1,'owner')", [owner.userId]);
  await pool.query("INSERT INTO github_identities (id,user_id,github_user_id,login) VALUES ('actor',$1,23,'fixture')", [owner.userId]);
  const resource = `${origin}/api/mcp/c/fixture`;
  await createMcpConnection({ id: 'fixture', userId: owner.userId, workspaceId: 'workspace', repositoryId: 'repository', branch: 'main', configRevision: 'fixture', resource, label: 'Fixture ledger' });
  app = Fastify({ logger: false });
  const { registerBrowserOrigins } = await import('../src/lib/cors-origins.js');
  await registerBrowserOrigins(app, (await import('../src/config.js')).config);
  const { registerMcpSetupRoutes } = await import('../src/routes/mcp-setup.js');
  await registerMcpSetupRoutes(app, (request, reply) => {
    if (request.headers.origin !== origin || request.headers['x-csrf-token'] !== 'fixture-csrf') { reply.code(403).send({ code: 'CSRF' }); return false; }
    return true;
  }, { createClient: (id, userId, requestHeaders, body) => management.createOAuthClient(id, userId, requestHeaders, body, async () => true) });
  await app.register((await import('../src/routes/auth.js')).default);
  await app.register((await import('../src/routes/app.js')).default);
  const { handleMcpRequest } = await import('../src/services/mcp-gateway.js');
  app.post('/mcp/c/fixture', (request: FastifyRequest, reply: FastifyReply) => handleMcpRequest(request, reply, 'fixture'));
  if (process.env.MCP_FIXTURE_BROWSER === '1') {
    app.get('/mcp/connections', async (request: FastifyRequest, reply: FastifyReply) => {
      const session = await auth.api.getSession({ headers: new Headers({ cookie: request.headers.cookie ?? '' }) });
      if (!session || session.user.id !== owner.userId) return reply.code(401).send({ detail: 'Unauthorized' });
      reply.header('Set-Cookie', 'mcp_csrf=fixture-csrf; Path=/; SameSite=Lax');
      return { csrf_token: 'fixture-csrf', connections: [{ id: 'fixture', label: 'Fixture ledger', status: 'active', branch: 'main', repository_id: 'repository', resource, endpoint: resource, created_at: new Date().toISOString(), revoked_at: null }] };
    });
    app.get('/github/status', async () => ({ workspace: { id: 'workspace', name: 'Fixture', integration_status: 'ready' }, repository: { id: 'repository', full_name: 'fixture/ledger', default_branch: 'main' }, ledger_snapshot: { setup_status: 'completed', validation_status: 'valid' }, github_check: { status: 'healthy', checked_at: new Date().toISOString() } }));
  }
  const callback = 'https://client.example.test/callback';
  const input = { name: 'Cloud client', redirect_uri: callback, access: 'reviewed_write', client_type: 'cloud' };
  const ownerHeaders = { cookie: owner.cookie, origin, 'x-csrf-token': 'fixture-csrf' };
  step = 'validation';
  for (const redirect_uri of ['http://client.example.test/callback', 'https://user:password@client.example.test/callback', 'https://client.example.test/*', 'https://client.example.test/callback#fragment']) assert.throws(() => management.validateOAuthSetup({ ...input, redirect_uri }));
  assert.throws(() => management.validateOAuthSetup({ ...input, skip_consent: true }));
  assert.equal((await app.inject({ method: 'POST', url: '/mcp/connections/fixture/oauth-clients', headers: { cookie: owner.cookie, origin }, payload: input })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/mcp/connections/fixture/setup', headers: { cookie: other.cookie } })).statusCode, 404);
  step = 'registration';
  const created = await app.inject({ method: 'POST', url: '/mcp/connections/fixture/oauth-clients', headers: ownerHeaders, payload: input });
  assert.equal(created.statusCode, 201);
  const credentials = created.json(); assert.ok(credentials.client_id); assert.ok(credentials.client_secret); assert.equal(created.headers['cache-control'], 'no-store');
  const stored = (await pool.query('SELECT "clientSecret","requirePKCE","userId" FROM "oauthClient" WHERE "clientId"=$1', [credentials.client_id])).rows[0];
  assert.notEqual(stored.clientSecret, credentials.client_secret); assert.equal(stored.requirePKCE, true); assert.equal(stored.userId, owner.userId);
  const setup = (await app.inject({ method: 'GET', url: '/mcp/connections/fixture/setup', headers: ownerHeaders })).json();
  assert.equal(setup.documentation_url, null); assert.equal(setup.clients[0].status, 'configured'); assert.ok(!JSON.stringify(setup).includes(credentials.client_secret));
  const publicClient = await management.createOAuthClient('fixture', owner.userId, headers, { ...input, name: 'Public', client_type: 'public', access: 'read' }, async () => true);
  assert.equal(publicClient.client_secret, null);
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/oauth2/create-client', headers: ownerHeaders, payload: {} })).statusCode, 404);
  step = 'authorization';
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const query = new URLSearchParams({ response_type: 'code', client_id: credentials.client_id, redirect_uri: callback,
    scope: 'openid offline_access ledger:read ledger:propose', code_challenge: challenge, code_challenge_method: 'S256', resource, state: 'fixture-state' });
  step = 'signed_login';
  const unauth = await app.inject({ method: 'GET', url: `/api/auth/oauth2/authorize?${query}`, headers: { accept: 'application/json' } });
  assert.equal(unauth.statusCode, 200);
  const loginQuery = new URL(unauth.json().url).search.slice(1);
  const login = await app.inject({ method: 'POST', url: '/api/auth/sign-in/email', headers: { origin, 'content-type': 'application/json' }, payload: { email: 'owner@example.test', password: owner.password, oauth_query: loginQuery } });
  assert.equal(login.statusCode, 200); assert.ok(login.json().url);
  assert.equal(new URL(login.json().url).pathname, '/mcp/consent');
  step = 'authorization';
  const authorization = await auth.handler(new Request(`${origin}/api/auth/oauth2/authorize?${query}`, { headers: { cookie: owner.cookie, accept: 'application/json' } }));
  const authorizationBody = await authorization.json(); assert.equal(authorization.status, 200);
  const signedQuery = new URL(authorizationBody.url).search.slice(1);
  step = 'consent_context';
  const context = await management.consentContext(owner.userId, headers, signedQuery);
  assert.equal(context.client_name, input.name); assert.equal(context.connection_name, 'Fixture ledger');
  await assert.rejects(() => management.consentContext(other.userId, new Headers({ cookie: other.cookie, origin }), signedQuery));
  await assert.rejects(() => management.consentContext(owner.userId, headers, signedQuery.replace('fixture-state', 'tampered')));
  const consent = await app.inject({ method: 'POST', url: '/api/auth/oauth2/consent', headers: ownerHeaders, payload: { accept: true, oauth_query: signedQuery } });
  assert.equal(consent.statusCode, 200);
  const consentBody = consent.json(); const redirect = new URL(consentBody.redirect_uri ?? consentBody.url);
  assert.equal(redirect.searchParams.get('state'), 'fixture-state');
  const code = redirect.searchParams.get('code'); assert.ok(code);
  const tokenResponse = await app.inject({ method: 'POST', url: '/api/auth/oauth2/token', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: credentials.client_id, client_secret: credentials.client_secret, redirect_uri: callback, code_verifier: verifier, resource }).toString() });
  assert.equal(tokenResponse.statusCode, 200); const tokens = tokenResponse.json(); assert.ok(tokens.access_token); assert.ok(tokens.refresh_token);
  const claims = JSON.parse(Buffer.from(tokens.access_token.split('.')[1], 'base64url').toString());
  assert.ok(await management.isOAuthClientActive(credentials.client_id, owner.userId, resource, claims.iat, claims['https://beanpilot.dev/mcp_token_generation']));
  step = 'refresh';
  const refreshed = await app.inject({ method: 'POST', url: '/api/auth/oauth2/token', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: credentials.client_id, client_secret: credentials.client_secret, resource }).toString() });
  assert.equal(refreshed.statusCode, 200); assert.ok(refreshed.json().refresh_token); assert.notEqual(refreshed.json().refresh_token, tokens.refresh_token);
  step = 'mcp';
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith(`${origin}/api/auth/`)) return auth.handler(new Request(url, init));
    return originalFetch(input, init);
  };
  const mcpHeaders = { host: new URL(origin).host, authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' };
  const mcpPayload = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
  for (const host of ['untrusted.example.test', new URL(origin).hostname + ':1010']) {
    const denied = await app.inject({ method: 'POST', url: '/mcp/c/fixture', headers: { ...mcpHeaders, host }, payload: mcpPayload });
    assert.equal(denied.statusCode, 403);
  }
  const mcp = await app.inject({ method: 'POST', url: '/mcp/c/fixture', headers: mcpHeaders, payload: mcpPayload });
  assert.equal(mcp.statusCode, 200);
  const mcpBody = mcp.headers['content-type']?.includes('text/event-stream') ? JSON.parse(mcp.body.split('\n').find((line: string) => line.startsWith('data: '))!.slice(6)) : mcp.json();
  assert.ok(mcpBody.result.tools.length > 0);
  step = 'hosted proposal discovery';
  assert(mcpBody.result.tools.some((tool: { name: string }) => tool.name === 'prepare_change_set'));
  assert(!mcpBody.result.tools.some((tool: { name: string }) => tool.name === 'proposal_apply'));
  step = 'hosted memory proposals';
  assert(mcpBody.result.tools.some((tool: { name: string }) => tool.name === 'prepare_guide_change'));
  const { ProposalLifecycleService } = await import('../src/services/mcp-proposals.js');
  const { issueMcpDeveloperToken, revokeMcpDeveloperToken } = await import('../src/db/mcp-connections.js');
  const developer = await issueMcpDeveloperToken('fixture', ['ledger:read', 'ledger:propose'], new Date(Date.now() + 120_000));
  const service = new ProposalLifecycleService({ encryptionKey: randomBytes(32),
    dispatch: async () => ({ outcome: 'succeeded', receipt: { status: 'published', commit_sha: 'b'.repeat(40) } }) });
  const guideProposal = (issuerId: string) => service.prepare({
    ownerUserId: owner.userId, connectionId: 'fixture', workspaceId: 'workspace', repositoryId: 'repository',
    branch: 'main', configRevision: 'fixture', issuerId, actionType: 'guide_change', schemaVersion: 'ledger.v1',
    baseHeadSha: 'a'.repeat(40), canonicalAction: { action_type: 'guide_change', content: 'private-guide' },
    exactReview: { diff: 'private-guide' }, expiresAt: new Date(Date.now() + 120_000),
  });
  const changeProposal = (issuerId: string) => service.prepare({
    ownerUserId: owner.userId, connectionId: 'fixture', workspaceId: 'workspace', repositoryId: 'repository',
    branch: 'main', configRevision: 'fixture', issuerId, actionType: 'change_set', schemaVersion: 'ledger.v1',
    baseHeadSha: 'a'.repeat(40), canonicalAction: { action_type: 'change_set', operations: [] },
    exactReview: { diff: 'private-change' }, expiresAt: new Date(Date.now() + 120_000),
  });
  const devPreview = await guideProposal(developer.id);
  const devChange = await changeProposal(developer.id);
  const sibling = await issueMcpDeveloperToken('fixture', ['ledger:read', 'ledger:propose'], new Date(Date.now() + 120_000));
  const siblingChange = await changeProposal(sibling.id);
  assert.equal((await service.get(owner.userId, devPreview.proposal.id)).review?.diff, 'private-guide');
  await revokeMcpDeveloperToken(developer.id, 'fixture');
  assert.equal((await service.get(owner.userId, devPreview.proposal.id)).review, null);
  await assert.rejects(() => service.approve({ ownerUserId: owner.userId, proposalId: devChange.proposal.id,
    idempotencyKey: 'revoked-developer-change', requestId: 'revoked-developer' }), { code: 'PROPOSAL_REVOKED' });
  assert.equal((await service.get(owner.userId, devChange.proposal.id)).review, null);
  const issuer = JSON.stringify({ clientId: credentials.client_id,
    generation: claims['https://beanpilot.dev/mcp_token_generation'], issuedAt: claims.iat });
  const oauthChange = await changeProposal(issuer);
  const oauthPreview = await guideProposal(issuer);
  const oauthRevoked = await guideProposal(issuer);
  const sessionId = (await auth.api.getSession({ headers }))!.session.id;
  const decision = await service.approve({ ownerUserId: owner.userId, proposalId: oauthPreview.proposal.id,
    idempotencyKey: 'fixture-decision-id', requestId: 'fixture-request', sessionId });
  assert.equal(decision.operation.status, 'succeeded');
  const guideRows = await pool.query("SELECT * FROM mcp_proposals WHERE action_type='guide_change'");
  assert.equal(guideRows.rowCount, 3);
  assert(guideRows.rows.every(row => row.encrypted_payload === null && row.payload_storage === 'memory'));
  assert(!JSON.stringify(guideRows.rows).includes('private-guide'));

  step = 'rotation';
  const replacement = await management.changeOAuthClient('fixture', owner.userId, credentials.client_id, headers, 'rotate');
  await assert.rejects(() => service.get(owner.userId, oauthRevoked.proposal.id));
  await assert.rejects(() => guideProposal(issuer));
  await assert.rejects(() => service.get(owner.userId, oauthChange.proposal.id), { code: 'PROPOSAL_REVOKED' });
  await assert.rejects(() => changeProposal(issuer));
  assert.equal((await service.get(owner.userId, siblingChange.proposal.id)).review?.diff, 'private-change');
  await service.reject(owner.userId, siblingChange.proposal.id);
  await revokeMcpDeveloperToken(sibling.id, 'fixture');
  assert.ok('client_secret' in replacement && replacement.client_secret && replacement.client_secret !== credentials.client_secret);
  assert.equal(await management.isOAuthClientActive(credentials.client_id, owner.userId, resource, claims.iat, claims['https://beanpilot.dev/mcp_token_generation']), false);
  assert.equal((await app.inject({ method: 'POST', url: '/mcp/c/fixture', headers: mcpHeaders, payload: mcpPayload })).statusCode, 401);
  step = 'replacement_secret_exchange';
  assert.equal((await service.get(owner.userId, oauthRevoked.proposal.id)).review, null);
  assert.ok('client_secret' in replacement && typeof replacement.client_secret === 'string');
  const renewQuery = new URLSearchParams(query); renewQuery.set('prompt', 'consent');
  const renewAuth = await app.inject({ method: 'GET', url: `/api/auth/oauth2/authorize?${renewQuery}`, headers: { cookie: owner.cookie, accept: 'application/json' } });
  assert.equal(renewAuth.statusCode, 200);
  step = 'replacement_consent';
  const renewConsent = await app.inject({ method: 'POST', url: '/api/auth/oauth2/consent', headers: ownerHeaders, payload: { accept: true, oauth_query: new URL(renewAuth.json().url).search.slice(1) } });
  assert.equal(renewConsent.statusCode, 200);
  const renewCode = new URL(renewConsent.json().redirect_uri ?? renewConsent.json().url).searchParams.get('code'); assert.ok(renewCode);
  const exchangeBody = { grant_type: 'authorization_code', code: renewCode, client_id: credentials.client_id, redirect_uri: callback, code_verifier: verifier, resource };
  const oldSecretExchange = await app.inject({ method: 'POST', url: '/api/auth/oauth2/token', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ ...exchangeBody, client_secret: credentials.client_secret }).toString() });
  assert.notEqual(oldSecretExchange.statusCode, 200);
  const retryAuthorize = await app.inject({ method: 'GET', url: `/api/auth/oauth2/authorize?${renewQuery}`, headers: { cookie: owner.cookie, accept: 'application/json' } });
  const retryConsent = await app.inject({ method: 'POST', url: '/api/auth/oauth2/consent', headers: ownerHeaders, payload: { accept: true, oauth_query: new URL(retryAuthorize.json().url).search.slice(1) } });
  assert.equal(retryConsent.statusCode, 200);
  const retryCode = new URL(retryConsent.json().redirect_uri ?? retryConsent.json().url).searchParams.get('code'); assert.ok(retryCode);
  exchangeBody.code = retryCode;
  step = 'replacement_form_exchange';
  const replacementExchange = await app.inject({ method: 'POST', url: '/api/auth/oauth2/token', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ ...exchangeBody, client_secret: replacement.client_secret }).toString() });
  assert.equal(replacementExchange.statusCode, 200);
  step = 'replacement_generation';
  const replacementAccess = replacementExchange.json().access_token;
  const replacementClaims = JSON.parse(Buffer.from(replacementAccess.split('.')[1], 'base64url').toString());
  assert.ok(await management.isOAuthClientActive(credentials.client_id, owner.userId, resource, replacementClaims.iat, replacementClaims['https://beanpilot.dev/mcp_token_generation']));
  assert.equal((await app.inject({ method: 'POST', url: '/mcp/c/fixture', headers: { ...mcpHeaders, authorization: `Bearer ${replacementAccess}` }, payload: mcpPayload })).statusCode, 200);
  step = 'public_loopback_and_decline';
  const localCallback = 'http://127.0.0.1:31417/callback';
  const localClient = await management.createOAuthClient('fixture', owner.userId, headers, { ...input, name: 'Local PKCE', redirect_uri: localCallback, client_type: 'public', access: 'read' }, async () => true);
  const localQuery = new URLSearchParams({ response_type: 'code', client_id: localClient.client_id, redirect_uri: localCallback, scope: 'openid offline_access ledger:read', code_challenge: challenge, code_challenge_method: 'S256', resource, state: 'local-state' });
  const localAuthorize = await app.inject({ method: 'GET', url: `/api/auth/oauth2/authorize?${localQuery}`, headers: { cookie: owner.cookie, accept: 'application/json' } });
  assert.equal(localAuthorize.statusCode, 200);
  const localSigned = new URL(localAuthorize.json().url).search.slice(1);
  const denied = await app.inject({ method: 'POST', url: '/api/auth/oauth2/consent', headers: ownerHeaders, payload: { accept: false, oauth_query: localSigned } });
  assert.equal(denied.statusCode, 200);
  assert.equal(new URL(denied.json().url ?? denied.json().redirect_uri).searchParams.get('error'), 'access_denied');
  const accepted = await app.inject({ method: 'POST', url: '/api/auth/oauth2/consent', headers: ownerHeaders, payload: { accept: true, oauth_query: localSigned } });
  assert.equal(accepted.statusCode, 200);
  const localCode = new URL(accepted.json().redirect_uri ?? accepted.json().url).searchParams.get('code'); assert.ok(localCode);
  const localTokens = await app.inject({ method: 'POST', url: '/api/auth/oauth2/token', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ grant_type: 'authorization_code', code: localCode, client_id: localClient.client_id, redirect_uri: localCallback, code_verifier: verifier, resource }).toString() });
  assert.equal(localTokens.statusCode, 200); assert.ok(localTokens.json().access_token);
  step = 'rotation_serialization';
  let releaseLock!: () => void;
  let lockEntered!: () => void;
  const entered = new Promise<void>(resolve => { lockEntered = resolve });
  const held = new Promise<void>(resolve => { releaseLock = resolve });
  const holding = management.withOAuthClientLock(credentials.client_id, async () => { lockEntered(); await held; });
  await entered;
  const contenders = await Promise.allSettled(Array.from({ length: 12 }, () => management.withOAuthClientLock(credentials.client_id, async () => 'unexpected')));
  assert.ok(contenders.every(result => result.status === 'rejected'));
  assert.equal((await pool.query('SELECT 1 AS alive')).rows[0].alive, 1);
  await assert.rejects(() => management.changeOAuthClient('fixture', owner.userId, credentials.client_id, headers, 'rotate'));
  const busyToken = await app.inject({ method: 'POST', url: '/api/auth/oauth2/token', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ client_id: credentials.client_id }).toString() });
  assert.equal(busyToken.statusCode, 503); assert.equal(busyToken.json().error, 'temporarily_unavailable');
  releaseLock(); await holding;
  await management.changeOAuthClient('fixture', owner.userId, credentials.client_id, headers, 'rotate');
  step = 'revocation';
  await assert.rejects(() => management.changeOAuthClient('fixture', other.userId, credentials.client_id, new Headers({ cookie: other.cookie }), 'revoke'));
  await management.changeOAuthClient('fixture', owner.userId, credentials.client_id, headers, 'revoke');
  assert.equal(await management.isOAuthClientActive(credentials.client_id, owner.userId, resource, Date.now() / 1000), false);
  const refresh = await auth.handler(new Request(`${origin}/api/auth/oauth2/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: credentials.client_id, client_secret: credentials.client_secret, resource }) }));
  assert.notEqual(refresh.status, 200);
  step = 'partial_registration_cleanup';
  const originalLink = auth.api.adminLinkClientResource;
  Object.assign(auth.api, { adminLinkClientResource: async () => { throw new Error('fixture_link_failure') } });
  try {
    await assert.rejects(() => management.createOAuthClient('fixture', owner.userId, headers, { ...input, name: 'Failed link fixture' }, async () => true));
    const orphan = await pool.query('SELECT disabled FROM "oauthClient" WHERE name=$1', ['Failed link fixture']);
    assert.equal(orphan.rows[0].disabled, true);
  } finally { Object.assign(auth.api, { adminLinkClientResource: originalLink }); }
  step = 'existing_writer_saturation';
  const connectionDb = await import('../src/db/mcp-connections.js');
  const originalCreate = auth.api.adminCreateOAuthClient;
  let releaseCreation!: () => void;
  let creationEntered!: () => void;
  const creationGate = new Promise<void>(resolve => { releaseCreation = resolve });
  const creationStarted = new Promise<void>(resolve => { creationEntered = resolve });
  Object.assign(auth.api, { adminCreateOAuthClient: async (args: Parameters<typeof originalCreate>[0]) => { creationEntered(); await creationGate; return originalCreate(args); } });
  const pendingRegistration = management.createOAuthClient('fixture', owner.userId, headers, { ...input, name: 'Saturation fixture' }, async () => true);
  await creationStarted;
  try {
    const writers = await Promise.allSettled(Array.from({ length: 12 }, (_, index) => index % 2
      ? connectionDb.renameMcpConnection('fixture', owner.userId, 'Should not rename')
      : connectionDb.revokeMcpConnection('fixture', owner.userId)));
    assert.ok(writers.every(result => result.status === 'rejected' && connectionDb.isMcpConnectionBusy(result.reason)));
    await connectionDb.touchMcpConnection('fixture');
    await assert.rejects(() => connectionDb.issueMcpDeveloperToken('fixture', ['ledger:read'], new Date(Date.now() + 60000)));
    assert.equal((await pool.query('SELECT 1 AS alive')).rows[0].alive, 1);
  } finally { releaseCreation(); Object.assign(auth.api, { adminCreateOAuthClient: originalCreate }); }
  const saturationClient = await pendingRegistration; assert.ok(saturationClient.client_id);
  step = 'connection_revoke_race';
  const blocker = await pool.connect();
  await blocker.query('BEGIN');
  await blocker.query("SELECT id FROM mcp_connections WHERE id='fixture' FOR UPDATE");
  const pendingCreate = management.createOAuthClient('fixture', owner.userId, headers, { ...input, name: 'Race fixture' }, async () => true);
  const expectedRejection = assert.rejects(pendingCreate);
  await blocker.query("UPDATE mcp_connections SET status='revoked' WHERE id='fixture'");
  await blocker.query('COMMIT'); blocker.release(); await expectedRejection;
  const raceRows = await pool.query('SELECT count(*)::int AS count FROM "oauthClient" WHERE name=$1', ['Race fixture']);
  assert.equal(raceRows.rows[0].count, 0);
  console.log(JSON.stringify({ scenario: 'cloud-setup', status: 'passed', checks: 'owner/CSRF, callbacks, backfill, one-time secret, signed login, public loopback PKCE, accept/deny, form code exchange, refresh rotation, MCP tools/list, secret rotation serialization, old-JWT rejection, revocation, partial cleanup and connection race' }));
  if (process.env.MCP_FIXTURE_BROWSER === '1') {
    await pool.query("UPDATE mcp_connections SET status='active' WHERE id='fixture'");
    browserServer = createServer(async (request, response) => {
      try {
        const path = (request.url ?? '/').split('?')[0];
        if (path === '/fixture-login') {
          response.setHeader('Set-Cookie', owner.cookie.split('; ').map(cookie => `${cookie}; Path=/; HttpOnly; SameSite=Lax`));
          response.writeHead(302, { location: '/mcp' }); response.end(); return;
        }
        if (path.startsWith('/api/')) {
          const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const result = await app!.inject({ method: request.method as 'GET' | 'POST', url: request.url!.startsWith('/api/auth/') ? request.url! : request.url!.slice(4), headers: request.headers, ...(chunks.length ? { payload: Buffer.concat(chunks) } : {}) });
          response.writeHead(result.statusCode, result.headers); response.end(result.body); return;
        }
        if (path.startsWith('/assets/') && /^[A-Za-z0-9._-]+$/.test(path.slice(8))) {
          response.setHeader('Content-Type', path.endsWith('.css') ? 'text/css' : 'application/javascript');
          response.end(await readFile(`../frontend/dist${path}`)); return;
        }
        response.setHeader('Content-Type', 'text/html'); response.end(await readFile('../frontend/dist/index.html'));
      } catch { response.statusCode = 500; response.end('Fixture error'); }
    });
    await new Promise<void>(resolve => browserServer!.listen(Number(new URL(origin).port), '127.0.0.1', resolve));
    console.log(JSON.stringify({ browser_fixture: 'ready', port: new URL(origin).port, pid: process.pid }));
    await new Promise<void>(resolve => { process.once('SIGTERM', () => resolve()); process.once('SIGINT', () => resolve()); });
  }

} catch (error) {
  console.error(JSON.stringify({ scenario: 'cloud-setup', status: 'failed', step, error_type: error instanceof Error ? error.name : 'Unknown', actual: typeof (error as { actual?: unknown }).actual === 'number' ? (error as { actual: number }).actual : undefined }));
  process.exitCode = 1;
} finally {
  globalThis.fetch = originalFetch;
  if (browserServer) await new Promise<void>(resolve => browserServer!.close(() => resolve()));
  await app?.close(); await closePool?.();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${database}"`);
  } finally {
    await admin.end();
  }
}
