CREATE TABLE workspace_activity (
  id UUID PRIMARY KEY,
  event_key TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('github_check', 'mcp_connection', 'publication')),
  outcome TEXT NOT NULL CHECK (outcome IN ('healthy', 'recovered', 'app_removed', 'suspended', 'access_removed', 'unavailable', 'connected', 'revoked', 'published')),
  request_id TEXT,
  reference_id TEXT,
  revision TEXT CHECK (revision IS NULL OR revision ~ '^[a-fA-F0-9]{40}$'),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX workspace_activity_owner_recent_idx
  ON workspace_activity (user_id, occurred_at DESC, id DESC);
CREATE INDEX workspace_activity_workspace_recent_idx
  ON workspace_activity (workspace_id, occurred_at DESC, id DESC);
CREATE INDEX workspace_activity_retention_idx
  ON workspace_activity (occurred_at);
