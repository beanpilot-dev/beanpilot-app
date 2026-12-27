-- MCP proposals are independent of conversations and retain only encrypted
-- canonical action/review material.  The owner/binding columns remain
-- plaintext solely for indexed authorization and invalidation checks.
CREATE TABLE mcp_proposals (
  id text PRIMARY KEY NOT NULL,
  owner_user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  connection_id text NOT NULL,
  workspace_id text NOT NULL,
  repository_id text NOT NULL,
  branch text NOT NULL,
  config_revision text NOT NULL,
  base_head_sha text NOT NULL,
  action_type text NOT NULL,
  schema_version text NOT NULL,
  state text NOT NULL DEFAULT 'active',
  payload_digest text NOT NULL,
  integrity_digest text NOT NULL,
  encrypted_payload text,
  encryption_key_version text NOT NULL,
  approval_idempotency_key text,
  approved_by_user_id text REFERENCES "user"(id) ON DELETE SET NULL,
  approved_at timestamp with time zone,
  rejection_reason text,
  failure_code text,
  expires_at timestamp with time zone NOT NULL,
  terminal_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT NOW(),
  updated_at timestamp with time zone NOT NULL DEFAULT NOW(),
  CONSTRAINT mcp_proposals_state_check CHECK (state IN ('active','queued','dispatching','succeeded','rejected','expired','invalidated','failed','reconciliation_required'))
);
CREATE INDEX idx_mcp_proposals_owner_state ON mcp_proposals(owner_user_id, state);
CREATE INDEX idx_mcp_proposals_binding ON mcp_proposals(connection_id, state);
CREATE INDEX idx_mcp_proposals_expiry ON mcp_proposals(state, expires_at);

CREATE TABLE mcp_operations (
  id text PRIMARY KEY NOT NULL,
  proposal_id text NOT NULL UNIQUE REFERENCES mcp_proposals(id) ON DELETE CASCADE,
  owner_user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'queued',
  idempotency_key text NOT NULL,
  request_id text,
  attempt integer NOT NULL DEFAULT 0,
  lease_id text,
  lease_expires_at timestamp with time zone,
  dispatch_started_at timestamp with time zone,
  receipt jsonb,
  failure_code text,
  created_at timestamp with time zone NOT NULL DEFAULT NOW(),
  updated_at timestamp with time zone NOT NULL DEFAULT NOW(),
  resolved_at timestamp with time zone,
  CONSTRAINT mcp_operations_state_check CHECK (state IN ('queued','dispatching','succeeded','failed','reconciliation_required','cancelled'))
);
CREATE UNIQUE INDEX idx_mcp_operations_owner_idempotency ON mcp_operations(owner_user_id, idempotency_key);
CREATE INDEX idx_mcp_operations_queue ON mcp_operations(state, lease_expires_at);
CREATE INDEX idx_mcp_operations_owner ON mcp_operations(owner_user_id, created_at);
