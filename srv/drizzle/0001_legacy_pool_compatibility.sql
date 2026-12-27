ALTER TABLE conversations ADD COLUMN IF NOT EXISTS workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE;
--> statement-breakpoint
UPDATE conversations c
SET workspace_id = wm.workspace_id
FROM workspace_members wm
WHERE c.workspace_id IS NULL AND c.user_id = wm.user_id AND wm.role = 'owner';
--> statement-breakpoint
ALTER TABLE history ADD COLUMN IF NOT EXISTS requires_user_input BOOLEAN NOT NULL DEFAULT FALSE;
--> statement-breakpoint
ALTER TABLE history ADD COLUMN IF NOT EXISTS last_client_request_id TEXT;
--> statement-breakpoint
ALTER TABLE github_installations ADD COLUMN IF NOT EXISTS workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE github_installations ADD COLUMN IF NOT EXISTS github_account_id BIGINT;
--> statement-breakpoint
ALTER TABLE github_installations ADD COLUMN IF NOT EXISTS github_account_login TEXT;
--> statement-breakpoint
ALTER TABLE github_installations ADD COLUMN IF NOT EXISTS target_type TEXT;
--> statement-breakpoint
ALTER TABLE github_installations ADD COLUMN IF NOT EXISTS repository_selection TEXT;
--> statement-breakpoint
ALTER TABLE github_installations ADD COLUMN IF NOT EXISTS permissions JSONB;
--> statement-breakpoint
ALTER TABLE github_installations ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
--> statement-breakpoint
ALTER TABLE github_installations ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'github_installations' AND column_name = 'user_id'
  ) THEN
    ALTER TABLE github_installations ALTER COLUMN user_id DROP NOT NULL;
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'github_installations' AND column_name = 'repo_full_name'
  ) THEN
    ALTER TABLE github_installations ALTER COLUMN repo_full_name DROP NOT NULL;
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'github_installations' AND column_name = 'installation_id'
  ) THEN
    ALTER TABLE github_installations ALTER COLUMN installation_id TYPE BIGINT;
    ALTER TABLE github_installations ALTER COLUMN installation_id DROP NOT NULL;
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'github_installations' AND column_name = 'user_id'
  ) THEN
    UPDATE github_installations gi
    SET workspace_id = wm.workspace_id
    FROM workspace_members wm
    WHERE gi.workspace_id IS NULL
      AND gi.user_id = wm.user_id
      AND wm.role = 'owner';
    CREATE INDEX IF NOT EXISTS idx_gh_install_userId ON github_installations (user_id);
  END IF;
END
$$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_conversations_workspace_id ON conversations (workspace_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_gh_install_workspace_id ON github_installations (workspace_id);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_gh_install_workspace_installation
ON github_installations (workspace_id, installation_id)
WHERE workspace_id IS NOT NULL AND installation_id IS NOT NULL;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'conversations_user_id_fkey'
  ) THEN
    UPDATE conversations SET user_id = (SELECT id FROM "user" ORDER BY "createdAt" LIMIT 1)
    WHERE user_id = 'default';
    ALTER TABLE conversations ADD CONSTRAINT conversations_user_id_fkey
      FOREIGN KEY (user_id) REFERENCES "user"(id);
  END IF;
END
$$;
