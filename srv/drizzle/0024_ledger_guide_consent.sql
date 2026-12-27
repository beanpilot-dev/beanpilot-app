-- Only opaque fingerprints. Guide text and reviews live outside PostgreSQL.
CREATE TABLE ledger_guide_consents (
  workspace_id text NOT NULL,
  user_id text NOT NULL,
  binding text NOT NULL,
  model_id text NOT NULL,
  digest text NOT NULL,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY (workspace_id, user_id),
  FOREIGN KEY (workspace_id, user_id) REFERENCES workspace_members(workspace_id, user_id) ON DELETE CASCADE
);
--> statement-breakpoint
-- A claim survives a process exit. Never reconstruct a change from the receipt.
CREATE TABLE guide_publications (
  id uuid PRIMARY KEY,
  workspace_id text NOT NULL,
  user_id text NOT NULL,
  binding text NOT NULL,
  base_head_sha text NOT NULL,
  outcome text NOT NULL DEFAULT 'unknown' CHECK (outcome IN ('unknown','succeeded','failed')),
  commit_sha text,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  CHECK ((outcome='succeeded') = (commit_sha IS NOT NULL)),
  FOREIGN KEY (workspace_id, user_id) REFERENCES workspace_members(workspace_id, user_id) ON DELETE CASCADE
);
