-- Existing account workspaces retain their GitHub binding. Guest databases
-- are disposable and are recreated when replacing the guest stack.
ALTER TABLE "workspaces"
  ADD COLUMN "storage_kind" text NOT NULL DEFAULT 'github',
  ADD CONSTRAINT "workspaces_storage_kind_check"
    CHECK ("storage_kind" IN ('github', 'ephemeral'));
