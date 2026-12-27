CREATE TABLE workflows (
  id text PRIMARY KEY NOT NULL,
  conversation_id text NOT NULL REFERENCES conversations(id) ON DELETE cascade,
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE cascade,
  repository_id text,
  protocol_mode text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  created_by_run_id text,
  superseded_by_workflow_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamp with time zone NOT NULL DEFAULT NOW(),
  updated_at timestamp with time zone NOT NULL DEFAULT NOW(),
  completed_at timestamp with time zone,
  CONSTRAINT workflows_protocol_mode_check CHECK (protocol_mode IN ('legacy_preview', 'pending_action')),
  CONSTRAINT workflows_status_check CHECK (status IN ('active', 'completed', 'discarded', 'superseded', 'expired', 'failed'))
);
--> statement-breakpoint
ALTER TABLE agent_runs ADD COLUMN workflow_id text REFERENCES workflows(id) ON DELETE set null;
--> statement-breakpoint
CREATE INDEX idx_agent_runs_workflow ON agent_runs(workflow_id);
--> statement-breakpoint
CREATE INDEX idx_workflows_conversation ON workflows(conversation_id);
--> statement-breakpoint
CREATE INDEX idx_workflows_workspace ON workflows(workspace_id);
--> statement-breakpoint
CREATE TABLE pending_actions (
  id text PRIMARY KEY NOT NULL,
  workflow_id text NOT NULL REFERENCES workflows(id) ON DELETE cascade,
  conversation_id text NOT NULL REFERENCES conversations(id) ON DELETE cascade,
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE cascade,
  repository_id text,
  creating_run_id text REFERENCES agent_runs(id) ON DELETE set null,
  supersedes_action_id text,
  action_type text NOT NULL,
  schema_version text NOT NULL,
  protocol_mode text NOT NULL DEFAULT 'pending_action',
  state text NOT NULL DEFAULT 'active',
  idempotency_key text NOT NULL,
  resolution_idempotency_key text,
  claim_id text,
  claimed_by_user_id text REFERENCES "user"(id) ON DELETE set null,
  opaque_payload jsonb NOT NULL,
  payload_digest text NOT NULL,
  integrity_digest text,
  display_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  base_head_sha text,
  result_receipt jsonb,
  failure_code text,
  expires_at timestamp with time zone NOT NULL,
  claimed_at timestamp with time zone,
  resolved_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT NOW(),
  updated_at timestamp with time zone NOT NULL DEFAULT NOW(),
  CONSTRAINT pending_actions_protocol_mode_check CHECK (protocol_mode = 'pending_action'),
  CONSTRAINT pending_actions_state_check CHECK (state IN ('active', 'claimed', 'applied', 'discarded', 'superseded', 'expired', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX idx_pending_actions_idempotency ON pending_actions(workflow_id, idempotency_key);
--> statement-breakpoint
CREATE UNIQUE INDEX idx_pending_actions_one_active ON pending_actions(workflow_id) WHERE state IN ('active', 'claimed');
--> statement-breakpoint
CREATE INDEX idx_pending_actions_conversation ON pending_actions(conversation_id);
--> statement-breakpoint
CREATE INDEX idx_pending_actions_workspace ON pending_actions(workspace_id);
--> statement-breakpoint
CREATE INDEX idx_pending_actions_state_expires ON pending_actions(state, expires_at);
--> statement-breakpoint
CREATE TABLE workflow_events (
  id text PRIMARY KEY NOT NULL,
  workflow_id text NOT NULL REFERENCES workflows(id) ON DELETE cascade,
  pending_action_id text REFERENCES pending_actions(id) ON DELETE set null,
  agent_run_id text REFERENCES agent_runs(id) ON DELETE set null,
  sequence integer NOT NULL,
  event_type text NOT NULL,
  actor_type text NOT NULL,
  actor_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamp with time zone NOT NULL DEFAULT NOW(),
  CONSTRAINT workflow_events_sequence_check CHECK (sequence > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX idx_workflow_events_sequence ON workflow_events(workflow_id, sequence);
--> statement-breakpoint
CREATE INDEX idx_workflow_events_workflow ON workflow_events(workflow_id);
--> statement-breakpoint
CREATE INDEX idx_workflow_events_pending_action ON workflow_events(pending_action_id);
