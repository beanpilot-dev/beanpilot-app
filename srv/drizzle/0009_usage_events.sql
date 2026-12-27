CREATE TABLE IF NOT EXISTS usage_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
  conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  agent_run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
  request_id TEXT,
  event_type TEXT NOT NULL,
  quantity INTEGER,
  unit TEXT NOT NULL,
  model TEXT,
  status TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT usage_events_quantity_check CHECK (quantity IS NULL OR quantity >= 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_usage_events_user_time
ON usage_events (user_id, created_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_usage_events_workspace_time
ON usage_events (workspace_id, created_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_usage_events_type_time
ON usage_events (event_type, created_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_usage_events_request_id
ON usage_events (request_id);
