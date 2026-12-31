-- A layout or an old "completed" status does not identify an approved branch.
-- Keep histories, but start with no publisher grant or reusable approval.
ALTER TABLE workspaces
  ADD COLUMN management_version text NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', ''),
  ADD COLUMN management_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN management_preview_hash text,
  ADD COLUMN management_preview_expires_at timestamptz;
--> statement-breakpoint
-- A signed user revocation must also invalidate callbacks still waiting on
-- GitHub, including first connections with no installation row yet.
ALTER TABLE github_identities ADD COLUMN verification_id text DEFAULT replace(gen_random_uuid()::text, '-', '');
--> statement-breakpoint
ALTER TABLE github_installations
  ADD COLUMN authorized_github_user_id bigint,
  ADD COLUMN user_permission text CHECK (user_permission IN ('read','write'));
--> statement-breakpoint
-- Only a previously verified identity matching a personal installation is
-- unambiguous. Other old installations require a fresh owner verification.
UPDATE github_installations i SET
  authorized_github_user_id=g.github_user_id, user_permission='write',
  last_check_status='unchecked', last_checked_at=NULL
FROM github_identities g JOIN workspace_members m ON m.user_id=g.user_id AND m.role='owner'
WHERE m.workspace_id=i.workspace_id AND i.target_type='User'
  AND i.github_account_id=g.github_user_id;
--> statement-breakpoint
UPDATE github_installations SET last_check_status='unavailable',
  last_check_reason='github_reconnect_required', last_checked_at=NULL
WHERE authorized_github_user_id IS NULL AND status='active';
--> statement-breakpoint
UPDATE workspaces w SET integration_status='revoked', integration_status_reason='github_reconnect_required'
FROM workspace_ledger_configs c JOIN github_repositories r ON r.id=c.repository_id
JOIN github_installations i ON i.id=r.installation_id
WHERE w.id=c.workspace_id AND w.storage_kind='github' AND w.integration_status IN ('ready','setting_up')
  AND i.authorized_github_user_id IS NULL AND i.status='active';
--> statement-breakpoint
ALTER TABLE workspace_ledger_configs ADD COLUMN read_revision text;
--> statement-breakpoint
-- Freeze the old exact MCP value. A connection still has to match its owner,
-- workspace, repository row, pinned branch and revision. No OAuth rows change.
UPDATE workspace_ledger_configs SET read_revision=
  to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') || ':' || coalesce(validated_head_sha,'')
WHERE setup_status='completed' AND validation_status='valid'
  AND beancount_entry_path IS NOT NULL AND sidecar_main_path IS NOT NULL AND sidecar_write_dir IS NOT NULL;
--> statement-breakpoint
-- array_to_json(text[]) uses the same compact serialization as JSON.stringify.
-- Never attach an unbound conversation, or one from a different old layout.
WITH verified AS (
  SELECT w.id, m.user_id,
    encode(sha256(convert_to(array_to_json(ARRAY['github:v1',m.user_id,w.id,r.repo_id::text,
      r.default_branch,c.beancount_entry_path,c.sidecar_main_path,c.sidecar_write_dir])::text,'UTF8')), 'hex') old_id,
    encode(sha256(convert_to(array_to_json(ARRAY['github:v2',m.user_id,w.id,r.repo_id::text,
      r.default_branch,c.beancount_entry_path])::text,'UTF8')), 'hex') new_id
  FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id AND m.role='owner'
  JOIN workspace_ledger_configs c ON c.workspace_id=w.id
  JOIN github_repositories r ON r.workspace_id=w.id AND r.id=c.repository_id
  WHERE w.storage_kind='github' AND c.read_revision IS NOT NULL AND r.default_branch IS NOT NULL
)
UPDATE conversations v SET hosted_binding_id=verified.new_id FROM verified
WHERE v.workspace_id=verified.id AND v.user_id=verified.user_id AND v.hosted_binding_id=verified.old_id;
--> statement-breakpoint
-- Scope changes retire both pending setup previews and old approvals, even
-- across A -> B -> A. Ordinary refreshes, commits and token rotation do not.
CREATE FUNCTION beanpilot_retire_management() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='workspaces' THEN
    NEW.management_enabled := false;
    NEW.management_version := replace(gen_random_uuid()::text,'-','');
    NEW.management_preview_hash := NULL;
    NEW.management_preview_expires_at := NULL;
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME='github_installations' THEN
    IF NOT EXISTS (
      SELECT 1 FROM workspace_ledger_configs c JOIN github_repositories r ON r.id=c.repository_id
      WHERE c.workspace_id=OLD.workspace_id AND r.installation_id=OLD.id
    ) THEN RETURN NEW; END IF;
  ELSIF TG_TABLE_NAME='github_repositories' THEN
    IF NOT EXISTS (
      SELECT 1 FROM workspace_ledger_configs c
      WHERE c.workspace_id=OLD.workspace_id AND c.repository_id=OLD.id
    ) THEN RETURN NEW; END IF;
  END IF;
  UPDATE workspaces SET management_enabled=false,
    management_version=replace(gen_random_uuid()::text,'-',''),
    management_preview_hash=NULL, management_preview_expires_at=NULL
  WHERE id=OLD.workspace_id;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  IF TG_TABLE_NAME='workspace_ledger_configs' THEN
    IF OLD.repository_id IS DISTINCT FROM NEW.repository_id
        OR OLD.beancount_entry_path IS DISTINCT FROM NEW.beancount_entry_path THEN
      NEW.read_revision := NULL;
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER workspace_access_reset BEFORE UPDATE ON workspaces FOR EACH ROW
WHEN (OLD.storage_kind IS DISTINCT FROM NEW.storage_kind
  OR (OLD.integration_status IS DISTINCT FROM NEW.integration_status AND NEW.integration_status <> 'ready'))
EXECUTE FUNCTION beanpilot_retire_management();
--> statement-breakpoint
CREATE TRIGGER ledger_access_reset BEFORE UPDATE ON workspace_ledger_configs FOR EACH ROW
WHEN ((OLD.repository_id,OLD.beancount_entry_path,OLD.sidecar_main_path,OLD.sidecar_write_dir,OLD.setup_status)
  IS DISTINCT FROM (NEW.repository_id,NEW.beancount_entry_path,NEW.sidecar_main_path,NEW.sidecar_write_dir,NEW.setup_status))
EXECUTE FUNCTION beanpilot_retire_management();
--> statement-breakpoint
CREATE TRIGGER standalone_access_reset BEFORE UPDATE ON standalone_bindings FOR EACH ROW
WHEN (OLD IS DISTINCT FROM NEW) EXECUTE FUNCTION beanpilot_retire_management();
--> statement-breakpoint
CREATE TRIGGER installation_access_reset BEFORE UPDATE ON github_installations FOR EACH ROW
WHEN ((OLD.status, OLD.installation_id, OLD.github_account_id, OLD.permissions->>'contents',
       OLD.authorized_github_user_id, OLD.user_permission) IS DISTINCT FROM
      (NEW.status, NEW.installation_id, NEW.github_account_id, NEW.permissions->>'contents',
       NEW.authorized_github_user_id, NEW.user_permission))
EXECUTE FUNCTION beanpilot_retire_management();
--> statement-breakpoint
CREATE TRIGGER repository_access_reset BEFORE UPDATE ON github_repositories FOR EACH ROW
WHEN ((OLD.enabled_status,OLD.installation_id,OLD.repo_id,OLD.default_branch)
   IS DISTINCT FROM (NEW.enabled_status,NEW.installation_id,NEW.repo_id,NEW.default_branch))
EXECUTE FUNCTION beanpilot_retire_management();
--> statement-breakpoint
CREATE TRIGGER ledger_access_removed BEFORE DELETE ON workspace_ledger_configs FOR EACH ROW
EXECUTE FUNCTION beanpilot_retire_management();
--> statement-breakpoint
CREATE TRIGGER standalone_access_removed BEFORE DELETE ON standalone_bindings FOR EACH ROW
EXECUTE FUNCTION beanpilot_retire_management();
--> statement-breakpoint
CREATE TRIGGER ledger_owner_removed BEFORE DELETE ON workspace_members FOR EACH ROW
WHEN (OLD.role='owner') EXECUTE FUNCTION beanpilot_retire_management();
--> statement-breakpoint
CREATE TRIGGER ledger_owner_changed BEFORE UPDATE ON workspace_members FOR EACH ROW
WHEN (OLD.role='owner' AND (OLD.user_id,OLD.role,OLD.workspace_id)
  IS DISTINCT FROM (NEW.user_id,NEW.role,NEW.workspace_id))
EXECUTE FUNCTION beanpilot_retire_management();
--> statement-breakpoint
ALTER TABLE workspace_activity
  DROP CONSTRAINT workspace_activity_event_type_check,
  DROP CONSTRAINT workspace_activity_outcome_check,
  ADD CONSTRAINT workspace_activity_type_check CHECK (event_type IN ('github_check','mcp_connection','publication','ledger_access')),
  ADD CONSTRAINT workspace_activity_outcome_check CHECK (outcome IN ('healthy','recovered','app_removed','suspended','access_removed','unavailable','connected','revoked','published','read_only','installed','adopted','disabled'));
