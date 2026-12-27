-- Leave hosted defaults, ledger configs and setup attempts unchanged.
ALTER TABLE "workspaces" DROP CONSTRAINT "workspaces_storage_kind_check";
--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_storage_kind_check"
  CHECK ("storage_kind" IN ('github', 'ephemeral', 'standalone'));
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_workspaces_standalone" ON "workspaces" ("storage_kind")
  WHERE "storage_kind" = 'standalone';
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_workspaces_id_storage_kind" ON "workspaces" ("id", "storage_kind");
--> statement-breakpoint
-- A single deployment row pins an actual owner membership and storage kind.
-- Deleting the member or changing the workspace kind must not reset ownership.
CREATE TABLE "standalone_bindings" (
  "storage_kind" text PRIMARY KEY DEFAULT 'standalone',
  "workspace_id" text NOT NULL,
  "owner_user_id" text NOT NULL,
  "source_id" text NOT NULL,
  "branch" text NOT NULL,
  "config_version" text NOT NULL,
  CONSTRAINT "standalone_bindings_kind_check" CHECK ("storage_kind" = 'standalone'),
  CONSTRAINT "standalone_bindings_source_check" CHECK ("source_id" ~ '^sha256:[0-9a-f]{64}$'),
  CONSTRAINT "standalone_bindings_branch_check" CHECK (length("branch") BETWEEN 1 AND 255),
  CONSTRAINT "standalone_bindings_config_check" CHECK ("config_version" ~ '^sha256:[0-9a-f]{64}$'),
  CONSTRAINT "standalone_bindings_workspace_fkey" FOREIGN KEY ("workspace_id", "storage_kind")
    REFERENCES "workspaces" ("id", "storage_kind"),
  CONSTRAINT "standalone_bindings_owner_fkey" FOREIGN KEY ("workspace_id", "owner_user_id")
    REFERENCES "workspace_members" ("workspace_id", "user_id")
);
