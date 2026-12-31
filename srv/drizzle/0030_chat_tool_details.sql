-- One immutable, compact JSON array per run. Keep this out of every ordinary
-- SELECT on activities, agent runs and conversation history. Never backfill.
CREATE TABLE IF NOT EXISTS agent_run_tool_details (
  run_id text PRIMARY KEY REFERENCES agent_runs(id) ON DELETE CASCADE,
  details json NOT NULL,
  CONSTRAINT agent_run_tool_details_bounds CHECK (
    json_typeof(details) = 'array' AND json_array_length(details) BETWEEN 1 AND 32
    AND octet_length(details::text) <= 131072
  )
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_agent_runs_final_message ON agent_runs(conversation_id,final_assistant_message_id)
  WHERE final_assistant_message_id IS NOT NULL;
