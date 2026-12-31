import fs from "node:fs/promises";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import pg from "pg";

dotenv.config();

const { Client } = pg;

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("[conversation-persistence] DATABASE_URL is required.");
  process.exit(1);
}

const dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationPath = path.resolve(dirname, "../drizzle/0002_conversation_persistence.sql");
const migrationSql = await fs.readFile(migrationPath, "utf8");
const detailsSql = await fs.readFile(path.resolve(dirname, "../drizzle/0030_chat_tool_details.sql"), "utf8");
const cutoverSql = await fs.readFile(path.resolve(dirname, "../drizzle/0017_structured_chat_cutover.sql"), "utf8");
const statements = migrationSql
  .split("--> statement-breakpoint")
  .map((statement) => statement.trim())
  .filter(Boolean);

const schemaName = `conversation_persistence_verify_${process.pid}`;
const client = new Client({ connectionString: databaseUrl });

try {
  await client.connect();
  await client.query(`CREATE SCHEMA ${quoteIdent(schemaName)}`);
  await client.query(`SET search_path TO ${quoteIdent(schemaName)}`);
  await client.query(`
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY
    )
  `);

  await runMigration();
  await runMigration();

  await assertTableExists("conversation_messages");
  await assertTableExists("conversation_context");
  await assertTableExists("agent_runs");
  await assertTableExists("agent_run_activities");
  await assertTableExists("agent_run_tool_details");

  await client.query("INSERT INTO conversations (id) VALUES ('conv_empty'), ('conv_active'), ('conv_other')");
  await client.query(`
    INSERT INTO conversation_messages (id, conversation_id, sequence, role, blocks, content, source)
    VALUES
      ('msg_user', 'conv_active', 1, 'user', '[{"type":"text","text":"hello"}]'::jsonb, 'hello', 'legacy_history'),
      ('msg_assistant', 'conv_active', 2, 'assistant', '[{"type":"markdown","text":"hi"}]'::jsonb, 'hi', 'agent'),
      ('msg_other', 'conv_other', 1, 'user', '[{"type":"text","text":"other"}]'::jsonb, 'other', 'legacy_history')
  `);
  await expectSqlState("23505", () => client.query(`
    INSERT INTO conversation_messages (id, conversation_id, sequence, role)
    VALUES ('msg_duplicate_sequence', 'conv_active', 2, 'assistant')
  `));
  await expectSqlState("23514", () => client.query(`
    INSERT INTO conversation_messages (id, conversation_id, sequence, role)
    VALUES ('msg_bad_role', 'conv_active', 3, 'invalid')
  `));
  await expectSqlState("23503", () => client.query(`
    INSERT INTO agent_runs (id, conversation_id, triggering_message_id, status)
    VALUES ('run_cross_trigger', 'conv_active', 'msg_other', 'queued')
  `));
  await expectSqlState("23503", () => client.query(`
    INSERT INTO agent_runs (id, conversation_id, final_assistant_message_id, status)
    VALUES ('run_cross_final', 'conv_active', 'msg_other', 'succeeded')
  `));

  await client.query(`
    INSERT INTO conversation_context (
      conversation_id,
      pinned_instructions,
      durable_brief,
      memory_facts,
      summary_text,
      summary_coverage_sequence,
      summary_revision
    )
    VALUES (
      'conv_active',
      'Prefer concise replies',
      'User is testing schema persistence',
      '[{"kind":"preference","text":"concise"}]'::jsonb,
      'Brief summary',
      2,
      1
    )
  `);

  await client.query(`
    INSERT INTO agent_runs (
      id,
      conversation_id,
      triggering_message_id,
      final_assistant_message_id,
      status,
      phase,
      client_request_id,
      request_id,
      context_manifest
    )
    VALUES (
      'run_1',
      'conv_active',
      'msg_user',
      'msg_assistant',
      'succeeded',
      'completed',
      'client_req_1',
      'req_1',
      '{"included_sequences":[1,2]}'::jsonb
    )
  `);
  await expectSqlState("23505", () => client.query(`
    INSERT INTO agent_runs (id, conversation_id, status, client_request_id)
    VALUES ('run_duplicate_client_request', 'conv_active', 'queued', 'client_req_1')
  `));

  await client.query(`
    INSERT INTO agent_run_activities (
      id,
      run_id,
      event_id,
      sequence,
      category,
      state,
      phase,
      actor,
      visibility,
      display_key,
      display_args,
      safe_detail_summary
    )
    VALUES (
      'activity_1',
      'run_1',
      'event_1',
      1,
      'dispatch',
      'completed',
      'completed',
      'srv',
      'timeline',
      'agent.run.completed',
      '{"duration_ms":100}'::jsonb,
      'Agent run completed'
    )
  `);
  await expectSqlState("23514", () => client.query(`
    INSERT INTO agent_run_activities (id, run_id, event_id, sequence, category, state, visibility)
    VALUES ('activity_bad_visibility', 'run_1', 'event_bad_visibility', 3, 'dispatch', 'completed', 'user')
  `));
  await expectSqlState("23505", () => client.query(`
    INSERT INTO agent_run_activities (id, run_id, event_id, sequence, category, state)
    VALUES ('activity_duplicate_event', 'run_1', 'event_1', 2, 'dispatch', 'completed')
  `));
  await expectSqlState("23505", () => client.query(`
    INSERT INTO agent_run_activities (id, run_id, event_id, sequence, category, state)
    VALUES ('activity_duplicate_sequence', 'run_1', 'event_2', 1, 'dispatch', 'completed')
  `));

  await checkCutover();
  for (const data of [[], Array(33).fill({}), [{ value: "界".repeat(45_000) }]]) {
    await expectSqlState("23514", () => client.query(
      "INSERT INTO agent_run_tool_details VALUES ('run_1', $1::json)", [JSON.stringify(data)]));
  }
  await client.query("INSERT INTO agent_run_tool_details VALUES ('run_1', '[{}]')");
  await expectSqlState("23505", () => client.query("INSERT INTO agent_run_tool_details VALUES ('run_1','[{}]')"));
  await client.query("DELETE FROM conversations WHERE id = 'conv_active'");
  assert.equal((await client.query("SELECT FROM agent_run_tool_details")).rowCount, 0);
  const cascade = await client.query(`
    SELECT
      (SELECT COUNT(*)::int FROM conversation_messages) AS messages,
      (SELECT COUNT(*)::int FROM conversation_context) AS context,
      (SELECT COUNT(*)::int FROM agent_runs) AS runs,
      (SELECT COUNT(*)::int FROM agent_run_activities) AS activities
  `);
  const row = cascade.rows[0];
  if (row.messages !== 1 || row.context !== 0 || row.runs !== 0 || row.activities !== 0) {
    throw new Error(`Cascade cleanup failed: ${JSON.stringify(row)}`);
  }

  console.log("[conversation-persistence] Schema migration verification passed.");
} finally {
  await client.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schemaName)} CASCADE`).catch(() => undefined);
  await client.end().catch(() => undefined);
}

async function runMigration() {
  for (const statement of statements) {
    await client.query(statement);
  }
  await client.query(detailsSql);
}

// The search path contains only the temporary schema. Even the table-absent
// checks must never reach a real conversation or the application's history.
async function checkCutover() {
  await client.query(cutoverSql);
  await client.query(`CREATE TABLE history (
    conversation_id text PRIMARY KEY, messages_json jsonb NOT NULL, last_client_request_id text
  )`);
  await client.query("CREATE TABLE pending_actions (id text, conversation_id text, creating_run_id text)");
  const prompt = { role: "user", content: "hello" };
  const reply = { role: "assistant", content: "hi" };
  const save = (rows) => client.query(
    `INSERT INTO history VALUES ('conv_active', $1, 'client_req_1')
     ON CONFLICT (conversation_id) DO UPDATE SET messages_json = excluded.messages_json`,
    [JSON.stringify(rows)],
  );
  const blocked = () => expectSqlState("P0001", () => client.query(cutoverSql));
  await client.query("INSERT INTO history VALUES ('conv_empty', $1, NULL)", [JSON.stringify([prompt])]);
  await blocked();
  await client.query("DELETE FROM history");
  await save({});
  await blocked();
  await save([prompt, prompt, reply]);
  await blocked();
  await save([prompt, { ...reply, content: "unmatched" }]);
  await blocked();
  await save([prompt, { ...reply, content: "hi\n" }]);
  await client.query(cutoverSql);
  await save([prompt, { ...reply, content: "" }]);
  await blocked();
  await client.query(`UPDATE conversation_messages SET blocks =
    '[{"type":"pending_action_summary","pending_action":{"id":"p"}}]' WHERE id='msg_assistant'`);
  await blocked();
  await client.query("INSERT INTO pending_actions VALUES ('p','conv_active','run_1')");
  await client.query(cutoverSql);
  await save([prompt, reply]);
  await client.query(cutoverSql);
  await client.query(`UPDATE agent_runs SET context_manifest =
    '{"assembly_mode":"legacy_history","included_message_count":2}'`);
  await blocked();
  await client.query("UPDATE agent_runs SET context_manifest = '{}'");
  await client.query("UPDATE conversation_messages SET source='onboarding_welcome_prompt' WHERE id='msg_user'");
  await save([reply]);
  await client.query(cutoverSql);
  await client.query("UPDATE conversation_messages SET source='user' WHERE id='msg_user'");
  const steps = [prompt, { role: "assistant", content: "" },
    { role: "user", content: JSON.stringify({ status: "success" }) }, reply];
  await save(steps);
  await blocked();
  await client.query("UPDATE agent_run_activities SET category='tool', state='started'");
  await client.query(cutoverSql);
  await save([prompt, steps[1], prompt, reply]);
  await blocked();
  await save(steps);
  await client.query(`INSERT INTO conversation_messages (id,conversation_id,sequence,role,content,source)
    VALUES ('receipt','conv_active',3,'system','confirmed','ui_action')`);
  await client.query(cutoverSql);
  assert.deepEqual((await client.query("SELECT messages_json FROM history")).rows[0].messages_json, steps);
  assert.equal((await client.query("SELECT count(*)::int AS n FROM conversation_messages")).rows[0].n, 4);
}

async function assertTableExists(tableName) {
  const result = await client.query(
    "SELECT to_regclass($1) AS table_name",
    [`${schemaName}.${tableName}`],
  );
  if (!result.rows[0]?.table_name) {
    throw new Error(`Missing table ${tableName}`);
  }
}

async function expectSqlState(code, action) {
  try {
    await action();
  } catch (error) {
    if (error?.code === code) {
      return;
    }
    throw error;
  }
  throw new Error(`Expected PostgreSQL error ${code}`);
}

function quoteIdent(value) {
  return `"${value.replaceAll('"', '""')}"`;
}
