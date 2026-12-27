CREATE TABLE IF NOT EXISTS conversation_messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  role TEXT NOT NULL,
  blocks JSONB NOT NULL DEFAULT '[]'::jsonb,
  content TEXT,
  source TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT conversation_messages_role_check CHECK (role IN ('user', 'assistant', 'system', 'tool')),
  CONSTRAINT conversation_messages_sequence_check CHECK (sequence > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_messages_sequence
ON conversation_messages (conversation_id, sequence);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_messages_conversation_id
ON conversation_messages (conversation_id, id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_conversation_messages_conversation
ON conversation_messages (conversation_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS conversation_context (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  pinned_instructions TEXT,
  durable_brief TEXT,
  memory_facts JSONB NOT NULL DEFAULT '[]'::jsonb,
  summary_text TEXT,
  summary_coverage_sequence INTEGER NOT NULL DEFAULT 0,
  summary_revision INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  triggering_message_id TEXT,
  triggering_action_id TEXT,
  final_assistant_message_id TEXT,
  status TEXT NOT NULL,
  phase TEXT,
  client_request_id TEXT,
  request_id TEXT,
  agent_version TEXT,
  prompt_version TEXT,
  context_manifest JSONB NOT NULL DEFAULT '{}'::jsonb,
  failure_code TEXT,
  failure_message TEXT,
  failure_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  started_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT agent_runs_status_check CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  CONSTRAINT agent_runs_triggering_message_conversation_fkey
    FOREIGN KEY (conversation_id, triggering_message_id)
    REFERENCES conversation_messages(conversation_id, id),
  CONSTRAINT agent_runs_final_message_conversation_fkey
    FOREIGN KEY (conversation_id, final_assistant_message_id)
    REFERENCES conversation_messages(conversation_id, id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_agent_runs_conversation
ON agent_runs (conversation_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_agent_runs_request_id
ON agent_runs (request_id);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_runs_client_request
ON agent_runs (conversation_id, client_request_id)
WHERE client_request_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS agent_run_activities (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  category TEXT NOT NULL,
  state TEXT NOT NULL,
  phase TEXT,
  actor TEXT,
  task_identifier TEXT,
  visibility TEXT NOT NULL DEFAULT 'internal',
  display_key TEXT,
  display_args JSONB NOT NULL DEFAULT '{}'::jsonb,
  safe_detail_summary TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT agent_run_activities_sequence_check CHECK (sequence > 0),
  CONSTRAINT agent_run_activities_visibility_check CHECK (visibility IN ('internal', 'timeline', 'details'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_run_activities_sequence
ON agent_run_activities (run_id, sequence);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_run_activities_event
ON agent_run_activities (run_id, event_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_agent_run_activities_run
ON agent_run_activities (run_id);
