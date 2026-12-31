/** Exercise the actual test entry points without opening any database sockets. */
import assert from "node:assert/strict";
import { mock } from "node:test";
import pg from "pg";
import { postgresFixture } from "./postgres-fixture.js";

const url = "postgresql://localhost:1/postgres";
const queries: string[] = [];
const errors: string[] = [];
const releases: string[] = [];
let collision = true;
let testPool: pg.Pool | undefined;
const originalCode = process.exitCode;
try {
  mock.method(pg.Pool.prototype, "query", async (sql: string) => {
    queries.push(sql);
    if (collision) throw new Error("synthetic collision");
  });
  mock.method(pg.Pool.prototype, "end", async function (this: pg.Pool) {
    releases.push(this === testPool ? "test pool" : "admin");
  });
  mock.method(console, "error", (...args: string[]) => { errors.push(args.join(" ")); });

  for (const [script, env] of [
    ["test-mcp-connection-management", "MCP_CONNECTION_TEST_ADMIN_URL"],
    ["test-mcp-proposal-lifecycle", "MCP_PROPOSAL_TEST_ADMIN_URL"],
    ["verify-mcp-cloud-setup", "MCP_SCHEMA_TEST_ADMIN_URL"],
  ]) {
    const saved = process.env[env];
    process.env[env] = url;
    queries.length = releases.length = errors.length = 0;
    try {
      const run = import(`./${script}.js`);
      if (script === "verify-mcp-cloud-setup") {
        await run;
        assert.equal(process.exitCode, 1);
        assert.equal(JSON.parse(errors[0]).step, "setup");
      } else {
        await assert.rejects(run, /Test database creation failed/);
      }
      assert.equal(queries.length, 1, `${script} must never drop an unowned database`);
      assert.match(queries[0], /^CREATE DATABASE /);
      assert.deepEqual(releases, ["admin"]);
    } finally {
      if (saved === undefined) delete process.env[env];
      else process.env[env] = saved;
      process.exitCode = originalCode;
    }
  }

  // A failed app shutdown must not strand the other resources or hide the failure.
  collision = false;
  queries.length = releases.length = errors.length = 0;
  const fixture = postgresFixture(url, "test_cleanup");
  const target = await fixture.create();
  testPool = new pg.Pool({ connectionString: target.href });
  await fixture.close({
    app: { async close() { throw new Error("private diagnostic"); } },
    closePool: async () => { releases.push("pool"); },
    testPool,
  });
  const name = target.pathname.slice(1);
  assert.deepEqual(queries, [`CREATE DATABASE "${name}"`, `DROP DATABASE "${name}"`]);
  assert.deepEqual(releases, ["pool", "test pool", "admin"]);
  assert.deepEqual(errors, ["Test cleanup failed app"]);
  assert.equal(process.exitCode, 1);
} finally {
  process.exitCode = originalCode;
  mock.restoreAll();
}
console.log("PASS: failed PostgreSQL creation and cleanup isolation");
