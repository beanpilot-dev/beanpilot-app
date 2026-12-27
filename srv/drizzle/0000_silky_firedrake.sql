CREATE TABLE IF NOT EXISTS "user" (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  "emailVerified" BOOLEAN NOT NULL DEFAULT false,
  image TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "session" (
  id TEXT PRIMARY KEY,
  "expiresAt" TIMESTAMPTZ NOT NULL,
  token TEXT NOT NULL UNIQUE,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "ipAddress" TEXT,
  "userAgent" TEXT,
  "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_session_userId ON "session" ("userId");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "account" (
  id TEXT PRIMARY KEY,
  "accountId" TEXT NOT NULL,
  "providerId" TEXT NOT NULL,
  "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  "accessToken" TEXT,
  "refreshToken" TEXT,
  "idToken" TEXT,
  "accessTokenExpiresAt" TIMESTAMPTZ,
  "refreshTokenExpiresAt" TIMESTAMPTZ,
  scope TEXT,
  password TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_account_userId ON "account" ("userId");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "verification" (
  id TEXT PRIMARY KEY,
  identifier TEXT NOT NULL,
  value TEXT NOT NULL,
  "expiresAt" TIMESTAMPTZ NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_verification_identifier ON "verification" (identifier);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS activation_tokens (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_activation_tokens_token ON activation_tokens (token);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS invite_requests (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  getting_started TEXT NOT NULL,
  help_with TEXT,
  agreed_terms BOOLEAN NOT NULL,
  beta_updates BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT invite_requests_getting_started_check CHECK (
    getting_started IN ('maintain_github', 'local_or_other', 'new_to_beancount')
  )
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_invite_requests_email_unique
ON invite_requests (LOWER(email));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  integration_status TEXT NOT NULL DEFAULT 'not_connected',
  integration_status_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT workspaces_integration_status_check CHECK (
    integration_status IN (
      'not_connected',
      'installing',
      'installed_unverified',
      'installed_verified',
      'repos_selected',
      'setting_up',
      'ready',
      'failed',
      'revoked',
      'suspended'
    )
  )
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS workspace_members (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT workspace_members_role_check CHECK (role IN ('owner'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_members_user_owner
ON workspace_members (user_id)
WHERE role = 'owner';
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_members_workspace_user
ON workspace_members (workspace_id, user_id);
--> statement-breakpoint
INSERT INTO workspaces (id, name)
SELECT md5(u.id || ':default-workspace'), COALESCE(NULLIF(u.name, ''), u.email) || '''s Workspace'
FROM "user" u
WHERE NOT EXISTS (
  SELECT 1
  FROM workspace_members wm
  WHERE wm.user_id = u.id AND wm.role = 'owner'
)
ON CONFLICT (id) DO NOTHING;
--> statement-breakpoint
INSERT INTO workspace_members (id, workspace_id, user_id, role)
SELECT md5(u.id || ':owner-membership'), md5(u.id || ':default-workspace'), u.id, 'owner'
FROM "user" u
WHERE NOT EXISTS (
  SELECT 1
  FROM workspace_members wm
  WHERE wm.user_id = u.id AND wm.role = 'owner'
)
ON CONFLICT DO NOTHING;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL DEFAULT 'default',
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  tag TEXT,
  account_whitelist JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
--> statement-breakpoint
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE;
--> statement-breakpoint
UPDATE conversations c
SET workspace_id = wm.workspace_id
FROM workspace_members wm
WHERE c.workspace_id IS NULL AND c.user_id = wm.user_id AND wm.role = 'owner';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_conversations_workspace_id ON conversations (workspace_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS history (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  messages_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  requires_user_input BOOLEAN NOT NULL DEFAULT FALSE,
  last_client_request_id TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
--> statement-breakpoint
ALTER TABLE history ADD COLUMN IF NOT EXISTS requires_user_input BOOLEAN NOT NULL DEFAULT FALSE;
--> statement-breakpoint
ALTER TABLE history ADD COLUMN IF NOT EXISTS last_client_request_id TEXT;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS github_installations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  installation_id BIGINT,
  github_account_id BIGINT,
  github_account_login TEXT,
  target_type TEXT,
  repository_selection TEXT,
  permissions JSONB,
  status TEXT NOT NULL DEFAULT 'active',
  suspended_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT github_installations_status_check CHECK (status IN ('active', 'suspended', 'deleted'))
);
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
CREATE INDEX IF NOT EXISTS idx_gh_install_workspace_id ON github_installations (workspace_id);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_gh_install_workspace_installation
ON github_installations (workspace_id, installation_id)
WHERE workspace_id IS NOT NULL AND installation_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS github_identities (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  github_user_id BIGINT NOT NULL,
  login TEXT NOT NULL,
  avatar_url TEXT,
  access_token TEXT,
  refresh_token TEXT,
  token_expires_at TIMESTAMPTZ,
  scope TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_github_identities_user_github ON github_identities (user_id, github_user_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS github_repositories (
  id TEXT PRIMARY KEY,
  installation_id TEXT NOT NULL REFERENCES github_installations(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  repo_id BIGINT NOT NULL,
  full_name TEXT NOT NULL,
  owner TEXT NOT NULL,
  default_branch TEXT,
  private BOOLEAN NOT NULL DEFAULT true,
  enabled_status TEXT NOT NULL DEFAULT 'disabled',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT github_repositories_enabled_status_check CHECK (enabled_status IN ('enabled', 'disabled', 'removed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_github_repositories_workspace_repo ON github_repositories (workspace_id, repo_id);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_github_repositories_one_enabled
ON github_repositories (workspace_id)
WHERE enabled_status = 'enabled';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS onboarding_sessions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  state TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT onboarding_sessions_status_check CHECK (status IN ('installing', 'consumed', 'expired', 'failed'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_onboarding_sessions_workspace ON onboarding_sessions (workspace_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS workspace_ledger_configs (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  repository_id TEXT NOT NULL REFERENCES github_repositories(id) ON DELETE CASCADE,
  beancount_entry_path TEXT,
  sidecar_main_path TEXT,
  sidecar_write_dir TEXT,
  setup_status TEXT NOT NULL DEFAULT 'not_started',
  validation_status TEXT,
  validated_head_sha TEXT,
  validation_error_code TEXT,
  validated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT workspace_ledger_configs_setup_status_check CHECK (
    setup_status IN ('not_started', 'active', 'completed', 'cancelled', 'abandoned', 'failed', 'stale')
  )
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS ledger_setup_attempts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  repository_id TEXT NOT NULL REFERENCES github_repositories(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  stage TEXT NOT NULL,
  selected_entry_path TEXT,
  sidecar_main_path TEXT,
  sidecar_write_dir TEXT,
  expected_head_sha TEXT,
  validated_head_sha TEXT,
  last_error_code TEXT,
  discovery_result JSONB,
  preview_result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  CONSTRAINT ledger_setup_attempts_status_check CHECK (
    status IN ('active', 'completed', 'cancelled', 'abandoned', 'failed', 'stale')
  )
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_setup_attempts_one_active
ON ledger_setup_attempts (workspace_id)
WHERE status = 'active';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_ledger_setup_attempts_workspace ON ledger_setup_attempts (workspace_id);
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
