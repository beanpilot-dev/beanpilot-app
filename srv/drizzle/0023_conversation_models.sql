-- The empty conversation id represents the owner's explicit new-chat default.
CREATE TABLE model_selections (
  workspace_id text NOT NULL,
  user_id text NOT NULL,
  binding_id text NOT NULL,
  conversation_id text NOT NULL,
  revision text NOT NULL,
  source text NOT NULL CHECK (source IN ('builtin','personal')),
  provider text NOT NULL,
  domain text NOT NULL,
  model text NOT NULL,
  credential_version text NOT NULL,
  PRIMARY KEY (workspace_id, user_id, conversation_id),
  FOREIGN KEY (workspace_id, user_id) REFERENCES workspace_members(workspace_id, user_id) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE conversations ADD COLUMN standalone_binding_id text;
--> statement-breakpoint
CREATE INDEX conversation_owner_binding ON conversations(user_id, workspace_id, standalone_binding_id);
--> statement-breakpoint
ALTER TABLE pending_actions ADD COLUMN standalone_dispatched_at timestamptz;
--> statement-breakpoint
CREATE UNIQUE INDEX standalone_unconfirmed_publication ON pending_actions(workspace_id)
  WHERE state='applying' AND standalone_dispatched_at IS NOT NULL;
