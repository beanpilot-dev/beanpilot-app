-- Preserve the existing GitHub foreign key. Standalone connections pin the
-- whole deployment identity, so a rebind must retire old credentials first.
CREATE UNIQUE INDEX "idx_standalone_bindings_identity"
  ON "standalone_bindings" ("workspace_id", "owner_user_id", "source_id", "branch", "config_version");
--> statement-breakpoint
ALTER TABLE "mcp_connections"
  ALTER COLUMN "repository_id" DROP NOT NULL,
  ADD COLUMN "standalone_source_id" text,
  ADD CONSTRAINT "mcp_connections_source_check"
    CHECK (("repository_id" IS NULL) <> ("standalone_source_id" IS NULL)),
  ADD CONSTRAINT "mcp_connections_standalone_fkey"
    FOREIGN KEY ("workspace_id", "user_id", "standalone_source_id", "branch", "config_revision")
    REFERENCES "standalone_bindings" ("workspace_id", "owner_user_id", "source_id", "branch", "config_version");
