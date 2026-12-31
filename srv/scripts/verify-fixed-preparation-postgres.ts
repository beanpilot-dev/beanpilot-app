/** Disposable database only: atomic health guards and proposal review preparation. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import pg from "pg";
const adminUrl = process.env.FIXED_COST_TEST_ADMIN_URL;
if (!adminUrl) throw new Error("Disposable database URL required");
const admin = new pg.Pool({ connectionString: adminUrl });
const name = `fixed_cost_${process.pid}_${randomBytes(5).toString("hex")}`;
let fixture: pg.Pool | undefined, close: (() => Promise<void>) | undefined;
try {
  await admin.query(`CREATE DATABASE "${name}"`);
  const url = new URL(adminUrl); url.pathname = `/${name}`;
  process.env.DATABASE_URL = url.toString();
  process.env.BETTER_AUTH_URL = process.env.FRONTEND_URL = 'http://localhost:3000';
  process.env.MCP_PUBLIC_BASE_URL = 'http://localhost:3000/api/mcp';
  process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
  const { migrateDatabase } = await import("../src/db/migrate.js");
  close = (await import("../src/db/pool.js")).closePool;
  await migrateDatabase();
  fixture = new pg.Pool({ connectionString: url.toString() });
  await fixture.query(`INSERT INTO "user" (id,name,email) VALUES ('owner','Fixture','fixed-cost@example.test');
    INSERT INTO workspaces (id,name,integration_status) VALUES ('workspace','Fixture','ready');
    INSERT INTO workspace_members (id,workspace_id,user_id,role) VALUES ('member','workspace','owner','owner');
    INSERT INTO github_identities (id,user_id,github_user_id,login) VALUES ('actor','owner',23,'fixture');
    INSERT INTO github_installations (id,workspace_id,installation_id,status,permissions,authorized_github_user_id,user_permission,last_check_status,last_checked_at)
      VALUES ('installation','workspace',42,'active','{"contents":"write"}',23,'write','healthy',now());
    INSERT INTO github_repositories (id,installation_id,workspace_id,repo_id,full_name,owner,enabled_status)
      VALUES ('repository','installation','workspace',43,'fixture/repo','fixture','enabled');
    INSERT INTO workspace_ledger_configs (workspace_id,repository_id,setup_status,validation_status,beancount_entry_path,sidecar_main_path,sidecar_write_dir,validated_head_sha,validated_at)
      VALUES ('workspace','repository','completed','valid','main.beancount','data/agent_inc/main.beancount','data/agent_inc',repeat('a',40),NOW());`);
  const db = await import("../src/db/github.js");
  const revision = await db.getWorkspaceHealthRevision('workspace'); assert.ok(revision);
  await fixture.query(`UPDATE github_installations SET status='deleted',updated_at=clock_timestamp() WHERE id='installation';
    UPDATE workspaces SET integration_status='revoked',updated_at=clock_timestamp() WHERE id='workspace'`);
  assert.equal(await db.commitWorkspaceHealth({ workspaceId:'workspace',revision,status:'healthy',reason:null }),null);
  assert.equal((await fixture.query('SELECT status FROM github_installations')).rows[0].status,'deleted');
  // A check waiting on a locked row must compare the committed revocation, not an old observation.
  const before = await db.getWorkspaceHealthRevision('workspace'); assert.ok(before);
  const blocker = await fixture.connect();
  try {
    await blocker.query('BEGIN'); await blocker.query("SELECT id FROM workspaces WHERE id='workspace' FOR UPDATE");
    const pending = db.commitWorkspaceHealth({workspaceId:'workspace',revision:before,status:'healthy',reason:null});
    await blocker.query("UPDATE workspaces SET updated_at=clock_timestamp() WHERE id='workspace'");
    await blocker.query('COMMIT'); assert.equal(await pending,null);
  } finally { blocker.release(); }
  await fixture.query("UPDATE github_installations SET status='active',updated_at=clock_timestamp(); UPDATE workspaces SET integration_status='ready',updated_at=clock_timestamp()");
  const current = await db.getWorkspaceHealthRevision('workspace'); assert.ok(current);
  assert.deepEqual(await db.commitWorkspaceHealth({workspaceId:'workspace',revision:current,status:'healthy',reason:null}),{recovered:false});
  await fixture.query(`INSERT INTO workspaces (id,name,integration_status) VALUES ('workspace-other','Fixture','ready');
    INSERT INTO "user" (id,name,email) VALUES ('other','Fixture','fixed-other@example.test');
    INSERT INTO workspace_members (id,workspace_id,user_id,role) VALUES ('member-other','workspace-other','other','owner');
    INSERT INTO github_identities (id,user_id,github_user_id,login) VALUES ('actor-other','other',24,'other');
    INSERT INTO github_installations (id,workspace_id,installation_id,status,permissions,authorized_github_user_id,user_permission,last_check_status,last_checked_at)
      VALUES ('installation-other','workspace-other',42,'active','{"contents":"write"}',24,'write','healthy',now());
    INSERT INTO github_repositories (id,installation_id,workspace_id,repo_id,full_name,owner,enabled_status)
      VALUES ('repository-other','installation-other','workspace-other',43,'fixture/repo','fixture','enabled');
    INSERT INTO workspace_ledger_configs (workspace_id,repository_id,setup_status,validation_status,beancount_entry_path)
      VALUES ('workspace-other','repository-other','completed','valid','main.beancount');`);
  const tenantRevision = await db.getRepositoryAuthorizationRevision('workspace',42,43);
  assert.ok(tenantRevision);
  assert.ok(await db.getRepositoryAuthorizationRevision('workspace-other',42,43));
  assert.notEqual(tenantRevision,await db.getRepositoryAuthorizationRevision('workspace-other',42,43));
  await fixture.query("UPDATE workspaces SET integration_status='revoked',updated_at=clock_timestamp()");
  assert.equal(await db.getRepositoryAuthorizationRevision('workspace',42,43),null);
  await fixture.query("UPDATE workspaces SET integration_status='ready' WHERE id='workspace'");
  const connections = await import('../src/db/mcp-connections.js');
  await connections.createMcpConnection({id:'connection',userId:'owner',workspaceId:'workspace',repositoryId:'repository',branch:'main',configRevision:'revision',resource:'https://fixture.example.test/c/connection',label:'Fixture'});
  const {ProposalLifecycleService} = await import('../src/services/mcp-proposals.js');
  let warm = 0, applied = 0;
  const lifecycle = new ProposalLifecycleService({encryptionKey:randomBytes(32),prepareReview:async envelope=>{assert.equal(envelope.branch,'main');warm++;},dispatch:async()=>{applied++;return {outcome:'succeeded',receipt:{status:'published'}};}});
  const developer = await connections.issueMcpDeveloperToken('connection',['ledger:read','ledger:propose'],new Date(Date.now()+3600000));
  const prepared = await lifecycle.prepare({issuerId:developer.id,id:'fixture-proposal',ownerUserId:'owner',connectionId:'connection',workspaceId:'workspace',repositoryId:'repository',branch:'main',configRevision:'revision',baseHeadSha:'a'.repeat(40),actionType:'change_set',schemaVersion:'1',canonicalAction:{operations:[]},exactReview:{operations:[]}});
  await lifecycle.get('owner',prepared.proposal.id);
  await lifecycle.warmReview('other',prepared.proposal.id); assert.equal(warm,0);
  await lifecycle.warmReview('owner',prepared.proposal.id); assert.equal(warm,1);assert.equal(applied,0);
  // Exercise the browser route: a blocked read-only preparation must not delay review rendering.
  const Fastify = (await import('fastify')).default;
  const {auth} = await import('../src/lib/auth.js');
  Object.assign(auth.api,{getSession:async()=>({user:{id:'owner'},session:{id:'fixture-session',userId:'owner'}})});
  let releaseReview!: () => void;
  // Reuse the original decrypting service; only preparation is blocked.
  const originalWarm = lifecycle.warmReview.bind(lifecycle);
  let preparationCompleted!: Promise<void>;
  lifecycle.warmReview = (...args) => { preparationCompleted = (async()=>{await new Promise<void>(resolve=>{releaseReview=resolve}); await originalWarm(...args);})(); return preparationCompleted; };
  const app = Fastify({logger:false});
  const routes = (await import('../src/routes/mcp-proposals.js')).default;
  await app.register(routes,{lifecycle});
  try {
    const response = await app.inject({method:'GET',url:'/mcp/proposals/fixture-proposal'});
    assert.equal(response.statusCode,200); assert.equal(applied,0);
    assert.equal(typeof releaseReview,'function'); releaseReview(); await preparationCompleted; assert.equal(warm,2);
  } finally { await app.close(); }
  lifecycle.warmReview = originalWarm;
  await lifecycle.reject('owner',prepared.proposal.id);
  await lifecycle.warmReview('owner',prepared.proposal.id); assert.equal(warm,2);assert.equal(applied,0);
  console.log('PASS: atomic health revocation guards, exact token authorization revisions, owned active read-only proposal preparation.');
} finally {
  await close?.(); await fixture?.end();
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);await admin.end();
}
