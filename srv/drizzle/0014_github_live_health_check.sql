ALTER TABLE "github_installations"
  ADD COLUMN "last_check_status" text NOT NULL DEFAULT 'unchecked',
  ADD COLUMN "last_check_reason" text,
  ADD COLUMN "last_checked_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "github_installations"
  ADD CONSTRAINT "github_installations_last_check_status_check"
  CHECK ("last_check_status" IN ('unchecked', 'healthy', 'app_removed', 'suspended', 'repository_access_removed', 'unavailable'));
